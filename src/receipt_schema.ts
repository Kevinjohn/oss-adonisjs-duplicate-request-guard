import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import type { DriverConnection } from './connection_watcher.ts'
import { E_RECEIPT_SCHEMA } from './errors.ts'

/** Table created by the published migration. */
export const RECEIPTS_TABLE = 'request_receipts'

/** Qualify receipt queries so that a temporary table cannot shadow the migrated table. */
export const QUALIFIED_RECEIPTS_TABLE = `main.${RECEIPTS_TABLE}`

/** The main schema cookie observed while the receipt schema was locked and verified. */
export interface VerifiedReceiptSchema {
  connection: DriverConnection
  cookie: number
}

type SchemaCache = { kind: 'unverified' } | { kind: 'committed'; cookie: number }

/** Successful schema versions confirmed by a committed managed transaction. */
export class ReceiptSchema {
  #cache = new WeakMap<DriverConnection, SchemaCache>()

  /** Takes the writer lock before inspecting the receipt indexes. */
  async lockAndVerify(
    trx: TransactionClientContract,
    connection: DriverConnection
  ): Promise<VerifiedReceiptSchema> {
    try {
      await trx.rawQuery(`UPDATE ${QUALIFIED_RECEIPTS_TABLE} SET id = id WHERE 0`)
    } catch (error) {
      const sqliteError = error as NodeJS.ErrnoException
      if (
        sqliteError.code === 'SQLITE_ERROR' &&
        /(?:no such table: main\.request_receipts|no such column: id)$/.test(sqliteError.message)
      ) {
        throw new E_RECEIPT_SCHEMA()
      }
      throw error
    }

    const [{ schema_version: cookie }] = (await trx.rawQuery('PRAGMA main.schema_version')) as {
      schema_version: number
    }[]
    const cache = this.#cache.get(connection) ?? { kind: 'unverified' }
    const verification = { connection, cookie }
    if (cache.kind === 'committed' && cache.cookie === cookie) return verification

    // Match full unique indexes on exactly two real key columns, regardless of name or order.
    const indexes = (await trx.rawQuery(
      `SELECT identity_column.name AS identity_column
       FROM pragma_index_list(?, 'main') AS indexes
       JOIN pragma_index_xinfo(indexes.name, 'main') AS identity_column
       WHERE indexes."unique" = 1 AND indexes.partial = 0
         AND identity_column."key" = 1 AND identity_column.coll = 'BINARY'
         AND identity_column.name IN ('command_id', 'request_key')
         AND 2 = (SELECT count(*) FROM pragma_index_xinfo(indexes.name, 'main') WHERE "key" = 1)
         AND EXISTS (
           SELECT 1 FROM pragma_index_xinfo(indexes.name, 'main')
           WHERE "key" = 1 AND name = 'operation' AND coll = 'BINARY'
         )`,
      [RECEIPTS_TABLE]
    )) as { identity_column: string }[]
    const columns = new Set(indexes.map(({ identity_column: column }) => column))
    if (!columns.has('command_id') || !columns.has('request_key')) throw new E_RECEIPT_SCHEMA()
    return verification
  }

  /** Call after the managed owner commits. Host transactions can roll back and reuse a cookie. */
  rememberCommitted({ connection, cookie }: VerifiedReceiptSchema) {
    this.#cache.set(connection, { kind: 'committed', cookie })
  }
}
