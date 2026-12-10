import type { DriverConnection, KnexClient, KnexQuery } from './connection_watcher.ts'

type Lease = 'open' | 'ending' | 'lost'

/** PostgreSQL query events carry Knex's driver connection ID, even in a multi-connection pool. */
export class PostgresConnectionWatcher {
  #bindings = new WeakMap<DriverConnection, Lease>()
  #pools = new WeakMap<KnexClient, Map<string, DriverConnection>>()

  watch(client: KnexClient) {
    if (this.#pools.has(client)) return
    const connections = new Map<string, DriverConnection>()
    this.#pools.set(client, connections)
    client.pool.on('acquireSuccess', (_id, connection) => {
      this.#bindings.delete(connection)
      connections.set(connection.__knexUid, connection)
    })
    client.pool.on('release', (connection) => {
      connections.delete(connection.__knexUid)
      if (this.#bindings.has(connection)) this.#bindings.set(connection, 'lost')
    })

    const bound = (query: KnexQuery) => connections.get(query.__knexUid)
    client.on('query', (query) => {
      const connection = bound(query)
      if (!connection || this.#bindings.get(connection) === 'lost' || !query.__knexTxId) return
      // Knex transaction boundaries bypass the runner and have no queryContext property.
      if (!('queryContext' in query) && (query.sql === 'COMMIT;' || query.sql === 'ROLLBACK')) {
        this.#bindings.set(connection, 'ending')
      }
    })
    client.on('query-error', (error, query) => {
      const connection = bound(query)
      if (!connection || !query.__knexTxId) return
      // 25P02 leaves a failed transaction in place so ROLLBACK TO can recover it.
      if ((error as NodeJS.ErrnoException).code === '25P01') {
        this.#bindings.set(connection, 'lost')
      }
    })
    client.on('query-response', (response, query) => {
      const connection = bound(query)
      if (!connection || !query.__knexTxId || query.method !== 'raw') return
      const results = Array.isArray(response) ? response : [response]
      const ended = results.some(({ command }: { command?: string } = {}) => {
        if (command === 'COMMIT') return true
        if (command !== 'ROLLBACK') return false
        // PostgreSQL reports both ROLLBACK and ROLLBACK TO as ROLLBACK.
        const sql = query.sql.replaceAll(/\/\*[\s\S]*?\*\/|--[^\r\n]*/g, ' ')
        return !/^\s*ROLLBACK\s+(?:(?:WORK|TRANSACTION)\s+)?TO\b/i.test(sql)
      })
      if (ended) this.#bindings.set(connection, 'lost')
    })
  }

  bind(client: KnexClient, connection: DriverConnection) {
    this.#pools.get(client)!.set(connection.__knexUid, connection)
    if (!this.#bindings.has(connection)) this.#bindings.set(connection, 'open')
  }

  isOpen(connection: DriverConnection) {
    return this.#bindings.get(connection) === 'open'
  }
}
