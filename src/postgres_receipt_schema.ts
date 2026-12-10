import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { E_RECEIPT_SCHEMA } from './errors.ts'

/** Finds the first permanent receipt table on the effective search path, excluding session schemas. */
export async function resolvePostgresReceiptTable(
  trx: TransactionClientContract,
  maxIdentityBytes?: number
) {
  try {
    const { rows } = (await trx.rawQuery(`
      SELECT namespace.nspname AS schema_name
      FROM pg_catalog.unnest(pg_catalog.current_schemas(false)) WITH ORDINALITY AS path(name, priority)
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.nspname = path.name
      JOIN pg_catalog.pg_class AS relation ON relation.relnamespace = namespace.oid
      WHERE relation.relname = 'request_receipts' AND relation.relkind IN ('r', 'p')
        AND relation.relpersistence = 'p'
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
    const { rows: incompatiblePartitions } = (await trx.rawQuery(
      `WITH RECURSIVE receipt_relations(oid, is_root) AS (
         SELECT relation.oid, true
         FROM pg_catalog.pg_class AS relation
         JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
         WHERE namespace.nspname = ? AND relation.relname = 'request_receipts'
         UNION ALL
         SELECT inheritance.inhrelid, false
         FROM pg_catalog.pg_inherits AS inheritance
         JOIN receipt_relations AS parent ON parent.oid = inheritance.inhparent
       )
       SELECT relation.oid
       FROM receipt_relations
       JOIN pg_catalog.pg_class AS relation ON relation.oid = receipt_relations.oid
       WHERE relation.relkind NOT IN ('r', 'p') OR relation.relpersistence <> 'p'
         OR (NOT receipt_relations.is_root AND NOT relation.relispartition)
       LIMIT 1`,
      [schema]
    )) as { rows: { oid: number }[] }
    if (incompatiblePartitions.length > 0) throw new E_RECEIPT_SCHEMA()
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
      JOIN pg_catalog.pg_attribute AS scope_column
        ON scope_column.attrelid = relation.oid AND scope_column.attname = 'scope_id'
      JOIN pg_catalog.pg_attribute AS identity_column
        ON identity_column.attrelid = relation.oid
       AND identity_column.attname IN ('command_id', 'request_key')
      JOIN pg_catalog.pg_collation AS operation_collation
        ON operation_collation.oid = operation_column.attcollation
      JOIN pg_catalog.pg_collation AS scope_collation
        ON scope_collation.oid = scope_column.attcollation
      JOIN pg_catalog.pg_collation AS identity_collation
        ON identity_collation.oid = identity_column.attcollation
      JOIN pg_catalog.pg_collation AS index_collation_0
        ON index_collation_0.oid = idx.indcollation[0]
      JOIN pg_catalog.pg_collation AS index_collation_1
        ON index_collation_1.oid = idx.indcollation[1]
      JOIN pg_catalog.pg_am AS btree ON btree.amname = 'btree'
      JOIN pg_catalog.pg_opclass AS operation_class_0
        ON operation_class_0.oid = idx.indclass[0]
      JOIN pg_catalog.pg_opclass AS identity_class_1
        ON identity_class_1.oid = idx.indclass[1]
      JOIN pg_catalog.pg_opclass AS identity_class_0
        ON identity_class_0.oid = idx.indclass[0]
      JOIN pg_catalog.pg_opclass AS operation_class_1
        ON operation_class_1.oid = idx.indclass[1]
      WHERE namespace.nspname = ? AND relation.relname = 'request_receipts'
        AND idx.indisunique AND idx.indisvalid AND idx.indislive AND idx.indimmediate
        AND idx.indpred IS NULL AND idx.indnkeyatts = 2
        AND operation_column.atttypid IN ('text'::pg_catalog.regtype, 'character varying'::pg_catalog.regtype)
        AND scope_column.atttypid IN ('text'::pg_catalog.regtype, 'character varying'::pg_catalog.regtype)
        AND identity_column.atttypid IN ('text'::pg_catalog.regtype, 'character varying'::pg_catalog.regtype)
        AND (operation_column.atttypmod = -1 OR operation_column.atttypmod - 4 >= COALESCE(?::bigint, 0))
        AND (scope_column.atttypmod = -1 OR scope_column.atttypmod - 4 >= COALESCE(?::bigint, 0))
        AND (identity_column.atttypmod = -1 OR identity_column.atttypmod - 4 >= COALESCE(?::bigint, 0))
        AND operation_collation.collisdeterministic
        AND scope_collation.collisdeterministic
        AND identity_collation.collisdeterministic
        AND index_collation_0.collisdeterministic
        AND index_collation_1.collisdeterministic
        AND (
          (idx.indkey[0] = operation_column.attnum AND idx.indkey[1] = identity_column.attnum
            AND operation_class_0.opcmethod = btree.oid
            AND operation_class_0.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace
            AND operation_class_0.opcdefault
            AND operation_class_0.opcname IN ('text_ops', 'varchar_ops')
            AND (operation_class_0.opcintype = operation_column.atttypid
              OR (operation_column.atttypid = 'character varying'::pg_catalog.regtype
                AND operation_class_0.opcintype = 'text'::pg_catalog.regtype))
            AND identity_class_1.opcmethod = btree.oid
            AND identity_class_1.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace
            AND identity_class_1.opcdefault
            AND identity_class_1.opcname IN ('text_ops', 'varchar_ops')
            AND (identity_class_1.opcintype = identity_column.atttypid
              OR (identity_column.atttypid = 'character varying'::pg_catalog.regtype
                AND identity_class_1.opcintype = 'text'::pg_catalog.regtype)))
          OR
          (idx.indkey[1] = operation_column.attnum AND idx.indkey[0] = identity_column.attnum
            AND operation_class_1.opcmethod = btree.oid
            AND operation_class_1.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace
            AND operation_class_1.opcdefault
            AND operation_class_1.opcname IN ('text_ops', 'varchar_ops')
            AND (operation_class_1.opcintype = operation_column.atttypid
              OR (operation_column.atttypid = 'character varying'::pg_catalog.regtype
                AND operation_class_1.opcintype = 'text'::pg_catalog.regtype))
            AND identity_class_0.opcmethod = btree.oid
            AND identity_class_0.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace
            AND identity_class_0.opcdefault
            AND identity_class_0.opcname IN ('text_ops', 'varchar_ops')
            AND (identity_class_0.opcintype = identity_column.atttypid
              OR (identity_column.atttypid = 'character varying'::pg_catalog.regtype
                AND identity_class_0.opcintype = 'text'::pg_catalog.regtype)))
        )
    `,
      [schema, maxIdentityBytes ?? 0, maxIdentityBytes ?? 0, maxIdentityBytes ?? 0]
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
