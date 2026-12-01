import { RuntimeException } from '@adonisjs/core/exceptions'

/** A Lucid connection: `client` is its knex instance, unset once the connection is closed. */
export interface LucidConnection {
  name: string
  client?: unknown
  once(event: 'disconnect', listener: () => void): unknown
}

interface WriterClaim {
  client: unknown
}

type WriterState = { kind: 'available' } | { kind: 'registered'; writer: LucidConnection }

/** Tracks the one active Lucid writer per SQLite real path. */
export class WriterRegistry {
  #writersByDatabasePath = new Map<string, LucidConnection>()
  #claimsByWriter = new WeakMap<LucidConnection, Map<string, WriterClaim>>()

  #state(file: string): WriterState {
    const writer = this.#writersByDatabasePath.get(file)
    // Recover if the host removed Lucid's disconnect listeners before closing the pool.
    if (writer?.client === undefined) return { kind: 'available' }
    const claim = this.#claimsByWriter.get(writer)?.get(file)
    if (claim?.client !== writer.client) return { kind: 'available' }
    return { kind: 'registered', writer }
  }

  has(file: string) {
    return this.#state(file).kind === 'registered'
  }

  /** Claims the file for the connection's current pool. Reconnecting creates a new pool. */
  register(file: string, connection: LucidConnection) {
    const state = this.#state(file)
    if (state.kind === 'registered') {
      if (state.writer === connection) return
      throw new RuntimeException(
        `SQLite connections "${state.writer.name}" and "${connection.name}" share ${file}; run guarded commands through one connection`
      )
    }
    const claims = this.#claimsByWriter.get(connection) ?? new Map<string, WriterClaim>()
    const claim = { client: connection.client }
    // Lucid clears its client before emitting the event. An old callback cannot release a new pool.
    connection.once('disconnect', () => {
      if (this.#writersByDatabasePath.get(file) === connection && claims.get(file) === claim) {
        this.#writersByDatabasePath.delete(file)
        claims.delete(file)
      }
    })
    claims.set(file, claim)
    this.#claimsByWriter.set(connection, claims)
    this.#writersByDatabasePath.set(file, connection)
  }
}

/** Exported for tests only; not re-exported from the package entry. */
export const writerRegistry = new WriterRegistry()
