import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { E_RECEIPT_SCHEMA } from './errors.ts'

const compatibleKeySemantics = `AND NOT EXISTS (
          SELECT
          FROM (VALUES (0), (1)) AS key(position)
          LEFT JOIN pg_catalog.pg_attribute AS key_column
            ON key_column.attrelid = relation.oid AND key_column.attnum = idx.indkey[key.position]
            AND key_column.attname IN ('operation', 'command_id', 'request_key')
          LEFT JOIN pg_catalog.pg_collation AS key_collation
            ON key_collation.oid = key_column.attcollation AND key_collation.collisdeterministic
          LEFT JOIN pg_catalog.pg_opclass AS key_class ON key_class.oid = idx.indclass[key.position]
            AND key_class.opcmethod = btree.oid
            AND key_class.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace
            AND key_class.opcdefault AND key_class.opcname IN ('text_ops', 'varchar_ops')
            AND (key_class.opcintype = key_column.atttypid
              OR (key_column.atttypid = 'character varying'::pg_catalog.regtype
                AND key_class.opcintype = 'text'::pg_catalog.regtype))
          WHERE key_class.oid IS NULL OR key_collation.oid IS NULL
            OR idx.indcollation[key.position] <> key_column.attcollation
        )`

/** Finds the first permanent receipt table on the effective search path, excluding session schemas. */
export async function resolvePostgresReceiptTable(
  trx: TransactionClientContract,
  maxIdentityBytes?: number
) {
  try {
    const { rows } = (await trx.rawQuery(`
      SELECT namespace.nspname AS schema_name, relation.oid::text AS relation_id
      FROM pg_catalog.unnest(pg_catalog.current_schemas(false)) WITH ORDINALITY AS path(name, priority)
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.nspname = path.name
      JOIN pg_catalog.pg_class AS relation ON relation.relnamespace = namespace.oid
      WHERE relation.relname = 'request_receipts' AND relation.relkind IN ('r', 'p')
        AND relation.relpersistence = 'p'
        AND namespace.oid <> pg_catalog.pg_my_temp_schema()
        AND NOT pg_catalog.pg_is_other_temp_schema(namespace.oid)
      ORDER BY path.priority LIMIT 1
    `)) as { rows: { schema_name: string; relation_id: string }[] }
    const schema = rows[0]?.schema_name
    if (!schema) throw new E_RECEIPT_SCHEMA()

    // Knex treats question marks as placeholders even inside quoted identifiers.
    const identifier = schema
      .replaceAll('\\', '\\005c')
      .replaceAll('?', '\\003f')
      .replaceAll('"', '""')
    const table = `U&"${identifier}"."request_receipts"`
    // Take the same table lock as an insert before inspection so concurrent requests can proceed.
    // Structural or schema-resolution DDL requires the documented quiesced migration window.
    await trx.rawQuery(`LOCK TABLE ${table} IN ROW EXCLUSIVE MODE`)
    await assertPostgresReceiptTable(trx, schema, rows[0].relation_id)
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
      JOIN pg_catalog.pg_am AS btree ON btree.amname = 'btree'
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
        AND ((idx.indkey[0] = operation_column.attnum AND idx.indkey[1] = identity_column.attnum)
          OR (idx.indkey[1] = operation_column.attnum AND idx.indkey[0] = identity_column.attnum))
        ${compatibleKeySemantics}
    `,
      [schema, maxIdentityBytes ?? 0, maxIdentityBytes ?? 0, maxIdentityBytes ?? 0]
    )) as { rows: { identity_column: string }[] }
    const identities = new Set(indexes.map(({ identity_column }) => identity_column))
    if (!identities.has('command_id') || !identities.has('request_key'))
      throw new E_RECEIPT_SCHEMA()
    return { table, schema, relationId: rows[0].relation_id }
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === '42P01' || code === '42703') throw new E_RECEIPT_SCHEMA()
    throw error
  }
}

/** Rechecks the qualified name and inheritance shape against the locked relation. */
export async function assertPostgresReceiptTable(
  trx: TransactionClientContract,
  schema: string,
  relationId: string
) {
  const { rows } = (await trx.rawQuery(
    `WITH RECURSIVE receipt_relations(oid, is_root) AS (
       SELECT relation.oid, true
       FROM pg_catalog.pg_class AS relation
       JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
       WHERE namespace.nspname = ? AND relation.relname = 'request_receipts'
         AND relation.oid = ?::pg_catalog.oid
       UNION ALL
       SELECT inheritance.inhrelid, false
       FROM pg_catalog.pg_inherits AS inheritance
       JOIN receipt_relations AS parent ON parent.oid = inheritance.inhparent
     )
     SELECT EXISTS (SELECT FROM receipt_relations WHERE is_root) AS found,
            EXISTS (
              SELECT FROM receipt_relations
              JOIN pg_catalog.pg_class AS relation ON relation.oid = receipt_relations.oid
              WHERE relation.relkind NOT IN ('r', 'p') OR relation.relpersistence <> 'p'
                OR (NOT receipt_relations.is_root AND NOT relation.relispartition)
                OR EXISTS (
                  SELECT FROM pg_catalog.pg_index AS arbiter
                  WHERE arbiter.indrelid = relation.oid AND arbiter.indislive
                    AND arbiter.indisready AND NOT arbiter.indimmediate
                )
            ) AS incompatible`,
    [schema, relationId]
  )) as { rows: { found: boolean; incompatible: boolean }[] }
  if (!rows[0].found || rows[0].incompatible) throw new E_RECEIPT_SCHEMA()
}

/** Classifies an immediate uniqueness error raised by the receipt insert itself. */
export async function isPostgresIdentityConflict(
  trx: TransactionClientContract,
  relationId: string,
  error: unknown
) {
  const { schema, table, constraint } = error as {
    schema?: string
    table?: string
    constraint?: string
  }
  if (!schema || !table || !constraint) return false
  const { rows } = (await trx.rawQuery(
    `WITH RECURSIVE relation_ancestors(oid) AS (
       SELECT named.oid
       FROM pg_catalog.pg_class AS named
       JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = named.relnamespace
       WHERE namespace.nspname = ? AND named.relname = ?
       UNION ALL
       SELECT inheritance.inhparent
       FROM pg_catalog.pg_inherits AS inheritance
       JOIN relation_ancestors AS child ON child.oid = inheritance.inhrelid
     )
     SELECT EXISTS (
       SELECT FROM pg_catalog.pg_class AS index_relation
       JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = index_relation.relnamespace
       JOIN pg_catalog.pg_index AS idx ON idx.indexrelid = index_relation.oid
       JOIN pg_catalog.pg_class AS relation ON relation.oid = idx.indrelid
       JOIN pg_catalog.pg_am AS btree ON btree.amname = 'btree'
       LEFT JOIN pg_catalog.pg_attribute AS first
         ON first.attrelid = relation.oid AND first.attnum = idx.indkey[0]
       LEFT JOIN pg_catalog.pg_attribute AS second
         ON second.attrelid = relation.oid AND second.attnum = idx.indkey[1]
       WHERE namespace.nspname = ? AND relation.relname = ? AND index_relation.relname = ?
         AND idx.indisunique AND idx.indisvalid AND idx.indislive AND idx.indimmediate
         AND idx.indnkeyatts = 2 AND idx.indpred IS NULL
         AND EXISTS (SELECT FROM relation_ancestors WHERE oid = ?::pg_catalog.oid)
         ${compatibleKeySemantics}
         AND ((first.attname = 'operation' AND second.attname IN ('command_id', 'request_key'))
           OR (second.attname = 'operation' AND first.attname IN ('command_id', 'request_key')))
     ) AS identity_conflict`,
    [schema, table, schema, table, constraint, relationId]
  )) as { rows: { identity_conflict: boolean }[] }
  return rows[0].identity_conflict
}
