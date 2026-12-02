import { RuntimeException } from '@adonisjs/core/exceptions'

interface WritePool {
  on(event: 'poolDestroySuccess', listener: () => void): void
}

/** The active write pool is cleared when Lucid or Knex closes it. */
export interface LucidConnection {
  name: string
  pool: WritePool | null | undefined
}

interface WriterClaim {
  pool: WritePool
}

type WriterState = { kind: 'available' } | { kind: 'registered'; writer: LucidConnection }

/** Tracks the one active Lucid writer per SQLite real path. */
export class WriterRegistry {
  #writersByDatabasePath = new Map<string, LucidConnection>()
  #claimsByWriter = new WeakMap<LucidConnection, Map<string, WriterClaim>>()

  #state(file: string): WriterState {
    const writer = this.#writersByDatabasePath.get(file)
    // Recover when Knex cleared or replaced a pool whose destruction callback was removed.
    if (!writer?.pool) return { kind: 'available' }
    const claim = this.#claimsByWriter.get(writer)?.get(file)
    if (claim?.pool !== writer.pool) return { kind: 'available' }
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
    const pool = connection.pool
    if (!pool)
      throw new RuntimeException(`SQLite connection "${connection.name}" has no write pool`)
    const claims = this.#claimsByWriter.get(connection) ?? new Map<string, WriterClaim>()
    const claim = { pool }
    // Lucid emits the same disconnect event for a read pool and clears its connection listeners.
    // The write pool reports its own destruction and removes its listeners afterwards.
    pool.on('poolDestroySuccess', () => {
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
