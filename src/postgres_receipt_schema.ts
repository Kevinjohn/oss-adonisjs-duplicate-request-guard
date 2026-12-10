import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { E_RECEIPT_SCHEMA } from './errors.ts'

/** Finds the first permanent receipt table on the effective search path, excluding session schemas. */
export async function resolvePostgresReceiptTable(trx: TransactionClientContract) {
  try {
    const { rows } = (await trx.rawQuery(`
      SELECT namespace.nspname AS schema_name
      FROM pg_catalog.unnest(pg_catalog.current_schemas(false)) WITH ORDINALITY AS path(name, priority)
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.nspname = path.name
      JOIN pg_catalog.pg_class AS relation ON relation.relnamespace = namespace.oid
      WHERE relation.relname = 'request_receipts' AND relation.relkind IN ('r', 'p')
        AND relation.relpersistence <> 't'
        AND namespace.oid <> pg_catalog.pg_my_temp_schema()
        AND NOT pg_catalog.pg_is_other_temp_schema(namespace.oid)
      ORDER BY path.priority LIMIT 1
    `)) as { rows: { schema_name: string }[] }
    const schema = rows[0]?.schema_name
    if (!schema) throw new E_RECEIPT_SCHEMA()

    // Knex treats question marks as placeholders even inside quoted identifiers.
    const identifier = schema
      .replaceAll('\\', '\\005c')
      .replaceAll('?', '\\003f')
      .replaceAll('"', '""')
    const table = `U&"${identifier}"."request_receipts"`
    // Take the same table lock as an insert before inspection. Concurrent requests share it,
    // while ordinary schema changes must wait until the transaction ends.
    await trx.rawQuery(`LOCK TABLE ${table} IN ROW EXCLUSIVE MODE`)
    await trx.rawQuery(`
      SELECT id, scope_id, command_id, operation, request_key, payload_hash, state,
             result, created_at, updated_at
      FROM ${table} LIMIT 0
    `)
    const { rows: indexes } = (await trx.rawQuery(
      `
      SELECT identity_column.attname AS identity_column
      FROM pg_catalog.pg_class AS relation
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      JOIN pg_catalog.pg_index AS idx ON idx.indrelid = relation.oid
      JOIN pg_catalog.pg_attribute AS operation_column
        ON operation_column.attrelid = relation.oid AND operation_column.attname = 'operation'
      JOIN pg_catalog.pg_attribute AS identity_column
        ON identity_column.attrelid = relation.oid
       AND identity_column.attname IN ('command_id', 'request_key')
      WHERE namespace.nspname = ? AND relation.relname = 'request_receipts'
        AND idx.indisunique AND idx.indisvalid AND idx.indislive AND idx.indimmediate
        AND idx.indpred IS NULL AND idx.indnkeyatts = 2
        AND ((idx.indkey[0] = operation_column.attnum AND idx.indkey[1] = identity_column.attnum)
          OR (idx.indkey[1] = operation_column.attnum AND idx.indkey[0] = identity_column.attnum))
    `,
      [schema]
    )) as { rows: { identity_column: string }[] }
    const identities = new Set(indexes.map(({ identity_column }) => identity_column))
    if (!identities.has('command_id') || !identities.has('request_key'))
      throw new E_RECEIPT_SCHEMA()
    return table
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === '42P01' || code === '42703') throw new E_RECEIPT_SCHEMA()
    throw error
  }
}
