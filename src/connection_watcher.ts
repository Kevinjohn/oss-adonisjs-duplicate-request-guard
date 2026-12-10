import type { QueryClientContract, TransactionClientContract } from '@adonisjs/lucid/types/database'
import { PostgresConnectionWatcher } from './postgres_connection_watcher.ts'

/** The driver connection a transaction is bound to: a better-sqlite3 Database or PostgreSQL Client. */
export interface DriverConnection {
  __knexUid: string
  inTransaction?: boolean
  connection?: {
    on(event: 'commandComplete', listener: (message: { text: string }) => void): void
  }
  getTransactionStatus?(): 'I' | 'T' | 'E' | null
}

export interface KnexQuery {
  __knexUid: string
  sql: string
  method?: string
  __knexTxId?: string
  queryContext?: unknown
}

/** The knex client behind a Lucid connection: its pool and its query events. */
export interface KnexClient {
  pool: {
    on(event: 'acquireSuccess', listener: (id: unknown, connection: DriverConnection) => void): void
    on(event: 'release', listener: (connection: DriverConnection) => void): void
  }
  on(event: 'query', listener: (query: KnexQuery) => void): void
  on(event: 'query-error', listener: (error: unknown, query: KnexQuery) => void): void
  on(event: 'query-response', listener: (response: unknown, query: KnexQuery) => void): void
}

type OwnerCompletion = 'commit' | 'rollback' | 'none'

type ConnectionState =
  | { kind: 'idle' }
  | { kind: 'acquired' }
  | { kind: 'in_transaction'; completion: OwnerCompletion }
  | { kind: 'committed' }
  | { kind: 'lost' }

/** The single-connection pool's current lease, used to route its query events. */
interface Watch {
  connection?: DriverConnection
}

/** Query and transaction clients share the dialect, which holds the query client and its connection. */
function requireKnexClient(client: QueryClientContract | TransactionClientContract) {
  return (
    client.dialect as unknown as { client: { connection: { client: { client: KnexClient } } } }
  ).client.connection.client.client
}

/** A knex transaction always resolves its own bound connection. */
export function acquireBoundDriverConnection(trx: TransactionClientContract) {
  return (
    trx.knexClient as unknown as { client: { acquireConnection(): Promise<DriverConnection> } }
  ).client.acquireConnection()
}

/** Knex's direct transaction statements lack the queryContext property added by its query runner. */
function ownerCompletion(query: KnexQuery): OwnerCompletion {
  if (!query.__knexTxId || 'queryContext' in query) return 'none'
  if (query.sql === 'COMMIT;') return 'commit'
  if (query.sql === 'ROLLBACK') return 'rollback'
  return 'none'
}

/** Observes transaction endings until the pool reassigns the connection. */
export class ConnectionWatcher {
  #postgres = new PostgresConnectionWatcher()
  #watchesByKnexClient = new WeakMap<KnexClient, Watch>()
  #states = new WeakMap<DriverConnection, ConnectionState>()

  /**
   * Arm at boot or on first deduplicated use. Observes only what happens after this call, per Knex
   * client: arm again after the connection is reopened.
   */
  watch(client: QueryClientContract | TransactionClientContract) {
    const knexClient = requireKnexClient(client)
    if (client.dialect.name === 'postgres') {
      this.#postgres.watch(knexClient)
      return
    }
    return this.#watchSqlite(knexClient)
  }

  #watchSqlite(knexClient: KnexClient) {
    const existing = this.#watchesByKnexClient.get(knexClient)
    if (existing) return existing
    const watch: Watch = {}
    this.#watchesByKnexClient.set(knexClient, watch)

    knexClient.pool.on('acquireSuccess', (_id, connection) => {
      watch.connection = connection
      this.#states.set(connection, {
        kind: connection.inTransaction === true ? 'lost' : 'acquired',
      })
    })
    knexClient.pool.on('release', (connection) => {
      if (watch.connection === connection) watch.connection = undefined
      const state = this.#states.get(connection)
      if (state?.kind === 'lost') return
      // Only a completed lease can confirm an owner commit. The same SQL from the host's raw
      // query runner leaves the lease active and marks it lost at the query boundary.
      if (connection.inTransaction !== false) this.#states.set(connection, { kind: 'lost' })
      else if (state?.kind === 'in_transaction' && state.completion === 'commit') {
        this.#states.set(connection, { kind: 'committed' })
      } else {
        this.#states.set(connection, { kind: 'idle' })
      }
    })
    const observeTransaction = (connection: DriverConnection, ownerCompletionFailed = false) => {
      const state = this.#states.get(connection)
      if (state?.kind !== 'in_transaction') return
      const ended =
        ownerCompletionFailed || (state.completion === 'none' && connection.inTransaction === false)
      if (!ended) return
      this.#states.set(connection, { kind: 'lost' })
    }
    knexClient.on('query', (query) => {
      const connection = watch.connection
      if (!connection) return
      if (connection.inTransaction === true) {
        this.#observeOpenTransaction(connection, ownerCompletion(query))
      } else {
        // A new query can start before the previous runner reports its response.
        observeTransaction(connection)
      }
    })

    knexClient.on('query-error', (_error, query) => {
      if (!watch.connection) return
      observeTransaction(watch.connection, ownerCompletion(query) !== 'none')
    })
    knexClient.on('query-response', () => {
      if (!watch.connection) return
      observeTransaction(watch.connection)
    })
    return watch
  }

  #observeOpenTransaction(connection: DriverConnection, completion: OwnerCompletion) {
    const state = this.#states.get(connection)
    if (state?.kind === 'lost') return
    // Any new transaction before the previous owner's lease ends is still on the old lease.
    const completing = state?.kind === 'in_transaction' && state.completion !== 'none'
    this.#states.set(
      connection,
      completing ? { kind: 'lost' } : { kind: 'in_transaction', completion }
    )
  }

  trackBoundConnection(trx: TransactionClientContract, connection: DriverConnection) {
    // The watcher may be armed after the pool handed this connection out.
    const knexClient = requireKnexClient(trx)
    if (trx.dialect.name === 'postgres') {
      this.#postgres.bind(knexClient, connection)
      return
    }
    this.#watchSqlite(knexClient).connection = connection
    if (connection.inTransaction === true) this.#observeOpenTransaction(connection, 'none')
    else this.#states.set(connection, { kind: 'lost' })
  }

  /** The bound client still owns the open transaction. */
  isTransactionOpen(connection: DriverConnection, postgres = false) {
    if (postgres) return this.#postgres.isOpen(connection)
    const state = this.#states.get(connection)
    return (
      state?.kind === 'in_transaction' &&
      state.completion === 'none' &&
      connection.inTransaction === true
    )
  }

  isLost(connection: DriverConnection, postgres = false) {
    if (postgres) return this.#postgres.isLost(connection)
    return this.#states.get(connection)?.kind === 'lost'
  }

  isFailedPostgresTransaction(connection: DriverConnection) {
    return this.#postgres.isFailedTransaction(connection)
  }

  isKnownFailedPostgresTransaction(connection: DriverConnection) {
    return this.#postgres.isKnownFailedTransaction(connection)
  }

  verifyPostgresTransaction(trx: TransactionClientContract, connection: DriverConnection) {
    return this.#postgres.verifyTransaction(trx, connection)
  }
}
