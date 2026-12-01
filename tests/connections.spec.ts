import { RuntimeException } from '@adonisjs/core/exceptions'
import { test } from '@japa/runner'
import { realpathSync } from 'node:fs'
import { mkdir, symlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { AppFactory } from '@adonisjs/core/factories/app'
import { LoggerFactory } from '@adonisjs/core/factories/logger'
import { Emitter } from '@adonisjs/core/events'
import { Database } from '@adonisjs/lucid/database'
import type { SqliteConfig } from '@adonisjs/lucid/types/database'
import * as api from '../index.ts'
import { requestDeduplicator } from '../index.ts'
import { writerRegistry } from '../src/receipts.ts'
import { WriterRegistry, type LucidConnection } from '../src/writer_registry.ts'
import {
  addProof,
  createDatabase,
  makeOperationInput,
  makeNoteOperation,
  prepareSchema,
} from './helpers.ts'

function openTestDatabase(filename: string) {
  const app = new AppFactory().create(new URL('file:///tmp/'), () => {})
  return new Database(
    {
      connection: 'sqlite',
      connections: {
        sqlite: { client: 'better-sqlite3', connection: { filename }, useNullAsDefault: true },
      },
    },
    new LoggerFactory().create(),
    new Emitter(app)
  )
}

function makeWriterPool() {
  const listeners: (() => void)[] = []
  const pool = {
    on(_event: 'poolDestroySuccess', listener: () => void) {
      listeners.push(listener)
    },
  }
  return { listeners, pool }
}

test.group('only better-sqlite3 is supported', () => {
  for (const name of ['postgres', 'mysql', 'mssql', 'sqlite3', 'libsql']) {
    test(`a ${name} connection is refused as unsupported configuration`, async ({ assert }) => {
      const fake = { dialect: { name }, connectionName: name, isTransaction: false } as never
      const { operation, calls } = makeNoteOperation()
      await assert.rejects(
        () => requestDeduplicator.execute(fake, operation, makeOperationInput(1)),
        RuntimeException
      )
      await assert.rejects(
        () =>
          requestDeduplicator.executeIn(
            { ...(fake as object), isTransaction: true } as never,
            operation,
            makeOperationInput(1)
          ),
        RuntimeException
      )
      assert.equal(calls.access, 0)
    })
  }
})

test.group('shared SQLite file detection', () => {
  test('a closed connection releases its file', async ({ assert }) => {
    const { db, file } = await createDatabase()
    db.manager.add('first', { client: 'better-sqlite3', connection: { filename: file } })
    const { operation } = makeNoteOperation()
    await addProof(db.connection(), 'p1')
    await addProof(db.connection(), 'p2')
    await requestDeduplicator.execute(db.connection('first'), operation, {
      ...makeOperationInput(1),
      authorization: { proofToken: 'p1' },
    })
    await db.manager.close('first')
    const outcome = await requestDeduplicator.execute(db.connection(), operation, {
      ...makeOperationInput(2),
      authorization: { proofToken: 'p2' },
    })
    assert.isFalse(outcome.replayed)
  })

  test('closing a Lucid read pool leaves its live write pool registered', async ({ assert }) => {
    const { db, file } = await createDatabase()
    const readFile = join(dirname(file), 'reader.sqlite3')
    // Lucid's SQLite config type omits replicas, but the runtime creates separate Knex pools.
    const config = {
      client: 'better-sqlite3',
      connection: { filename: file },
      useNullAsDefault: true,
      replicas: {
        read: { connection: [{ filename: readFile }] },
        write: { connection: { filename: file } },
      },
    } as unknown as SqliteConfig
    db.manager.add('replicated', config)
    requestDeduplicator.assertSupportedConnection(db.connection('replicated'))
    const lucid = db.manager.get('replicated')?.connection
    const reader = lucid?.readClient
    const writer = lucid?.client
    if (!lucid || !reader || !writer) throw new Error('Expected separate Lucid clients')
    try {
      assert.notStrictEqual(lucid.readPool, lucid.pool)
      await reader.raw('SELECT 1')
      await writer.raw('SELECT 1')
      let disconnects = 0
      lucid.once('disconnect', () => {
        disconnects++
      })

      await reader.destroy()
      assert.equal(disconnects, 1)
      assert.strictEqual(lucid.client, writer)
      assert.throws(
        () => requestDeduplicator.assertSupportedConnection(db.connection()),
        /SQLite connections "replicated" and "sqlite" share/
      )

      await writer.destroy()
      assert.isFalse(writerRegistry.has(file))
      assert.doesNotThrow(() => requestDeduplicator.assertSupportedConnection(db.connection()))
    } finally {
      await lucid.disconnect()
    }
  })

  test('closing connections on distinct files leaves nothing in the registry', async ({
    assert,
  }) => {
    const { file } = await createDatabase()
    const dir = realpathSync(dirname(file))
    for (const sequenceNumber of [1, 2, 3]) {
      const db = openTestDatabase(join(dir, `tenant${sequenceNumber}.sqlite3`))
      const connection = db.connection()
      requestDeduplicator.assertSupportedConnection(connection)
      assert.isTrue(writerRegistry.has(join(dir, `tenant${sequenceNumber}.sqlite3`)))
      await db.manager.closeAll()
      assert.isFalse(writerRegistry.has(join(dir, `tenant${sequenceNumber}.sqlite3`)))
    }
  })

  test('a closed write pool is swept even if its destruction listeners were removed', async ({
    assert,
  }) => {
    const { db, file } = await createDatabase()
    db.manager.add('first', { client: 'better-sqlite3', connection: { filename: file } })
    requestDeduplicator.assertSupportedConnection(db.connection('first'))
    const pool = db.manager.get('first')?.connection?.pool
    if (!pool) throw new Error('Expected a live SQLite write pool')
    // Remove Lucid's pool cleanup listener as well as the writer registration callback.
    pool.removeAllListeners('poolDestroySuccess')
    await db.manager.close('first')
    assert.doesNotThrow(() => requestDeduplicator.assertSupportedConnection(db.connection()))
  })

  test('the same Lucid object registers its new write pool on reconnect', async ({ assert }) => {
    const { db, file } = await createDatabase()
    const client = db.connection()
    requestDeduplicator.assertSupportedConnection(client)
    const lucid = db.manager.get('sqlite')?.connection
    if (!lucid) throw new Error('Expected a live SQLite writer')
    const pool = lucid.pool
    lucid.removeAllListeners('disconnect')
    await lucid.disconnect()
    lucid.connect()
    requestDeduplicator.assertSupportedConnection(client)
    assert.notStrictEqual(lucid.pool, pool)
    assert.isTrue(writerRegistry.has(file))
    await lucid.disconnect()
    assert.isFalse(writerRegistry.has(file))
  })

  test('an old write pool callback cannot release a newer registration for the same object', ({
    assert,
  }) => {
    const registry = new WriterRegistry()
    const first = makeWriterPool()
    const second = makeWriterPool()
    const connection: LucidConnection = { name: 'sqlite', pool: first.pool }
    const file = '/tmp/reconnected-writer.sqlite3'
    for (let i = 0; i < 3; i++) registry.register(file, connection)
    assert.lengthOf(first.listeners, 1)
    connection.pool = second.pool
    registry.register(file, connection)
    assert.lengthOf(second.listeners, 1)
    first.listeners[0]()
    assert.isTrue(registry.has(file))
    second.listeners[0]()
    assert.isFalse(registry.has(file))
  })

  test('a redundant write pool destruction callback is ignored', ({ assert }) => {
    const registry = new WriterRegistry()
    const { listeners, pool } = makeWriterPool()
    const connection: LucidConnection = { name: 'sqlite', pool }
    const file = '/tmp/redundant-pool-destruction.sqlite3'
    registry.register(file, connection)
    assert.isTrue(registry.has(file))
    listeners[0]()
    assert.isFalse(registry.has(file))
    assert.doesNotThrow(listeners[0])
  })

  test('a connection without a write pool is refused', ({ assert }) => {
    const registry = new WriterRegistry()
    const file = '/tmp/closed-writer.sqlite3'
    assert.throws(() => registry.register(file, { name: 'sqlite', pool: null }), /no write pool/)
    assert.isFalse(registry.has(file))
  })

  test('a second Database with the same connection name and file is refused', async ({
    assert,
  }) => {
    const { client, file } = await createDatabase()
    const { operation } = makeNoteOperation()
    await addProof(client, 'p1')
    await requestDeduplicator.execute(client, operation, {
      ...makeOperationInput(1),
      authorization: { proofToken: 'p1' },
    })
    const other = openTestDatabase(file)
    try {
      await assert.rejects(
        () => requestDeduplicator.execute(other.connection(), operation, makeOperationInput(2)),
        RuntimeException
      )
    } finally {
      await other.manager.closeAll()
    }
  })

  test('a symlinked path to the same file is refused', async ({ assert }) => {
    const { client, file } = await createDatabase()
    const { operation } = makeNoteOperation()
    await addProof(client, 'p1')
    await requestDeduplicator.execute(client, operation, {
      ...makeOperationInput(1),
      authorization: { proofToken: 'p1' },
    })
    const link = join(dirname(file), 'link', 'alias.sqlite3')
    await mkdir(dirname(link))
    await symlink(file, link)
    const other = openTestDatabase(link)
    try {
      await assert.rejects(
        () => requestDeduplicator.execute(other.connection(), operation, makeOperationInput(2)),
        RuntimeException
      )
    } finally {
      await other.manager.closeAll()
    }
  })

  test('a path padded with whitespace is the same file, as the driver trims it', async ({
    assert,
  }) => {
    const { client, file } = await createDatabase()
    requestDeduplicator.assertSupportedConnection(client)
    for (const padded of [`${file} `, ` ${file}`, `\t${file}\n`]) {
      const other = openTestDatabase(padded)
      try {
        assert.throws(
          () => requestDeduplicator.assertSupportedConnection(other.connection()),
          /share .*db\.sqlite3/
        )
      } finally {
        await other.manager.closeAll()
      }
    }
  })

  test('padded :memory: and blank filenames are anonymous, as the driver reads them', async ({
    assert,
  }) => {
    const dbs = [' :memory: ', ' :memory: ', '  ', '  '].map(openTestDatabase)
    try {
      for (const db of dbs)
        assert.doesNotThrow(() => requestDeduplicator.assertSupportedConnection(db.connection()))
    } finally {
      for (const db of dbs) await db.manager.closeAll()
    }
  })

  test('a file not created yet is matched through a symlinked directory', async ({ assert }) => {
    const { file } = await createDatabase()
    const realDir = join(dirname(file), 'real')
    const linkDir = join(dirname(file), 'alias')
    await mkdir(realDir)
    await symlink(realDir, linkDir)
    const first = openTestDatabase(join(realDir, 'new.sqlite3'))
    const second = openTestDatabase(join(linkDir, 'new.sqlite3'))
    try {
      assert.doesNotThrow(() => requestDeduplicator.assertSupportedConnection(first.connection()))
      assert.throws(
        () => requestDeduplicator.assertSupportedConnection(second.connection()),
        /share .*new\.sqlite3/
      )
    } finally {
      await first.manager.closeAll()
      await second.manager.closeAll()
    }
  })

  test('a path that cannot be inspected surfaces its error and is not registered', async ({
    assert,
  }) => {
    const { file } = await createDatabase()
    // The existing database file used as a directory: the path exists, it is not just missing.
    const unreachable = join(file, 'nested.sqlite3')
    const db = openTestDatabase(unreachable)
    try {
      assert.throws(
        () => requestDeduplicator.assertSupportedConnection(db.connection()),
        /^ENOTDIR\b/
      )
      assert.isFalse(writerRegistry.has(join(realpathSync(file), 'nested.sqlite3')))
    } finally {
      await db.manager.closeAll()
    }
  })

  test(':memory: databases are separate and never refused, even open side by side', async ({
    assert,
  }) => {
    const { operation } = makeNoteOperation()
    const dbs = [openTestDatabase(':memory:'), openTestDatabase(':memory:')]
    try {
      for (const db of dbs) {
        await prepareSchema(db.connection())
        await addProof(db.connection(), 'p1')
      }
      for (const db of dbs) {
        const outcome = await requestDeduplicator.execute(db.connection(), operation, {
          ...makeOperationInput(1),
          authorization: { proofToken: 'p1' },
        })
        assert.isFalse(outcome.replayed)
      }
    } finally {
      for (const db of dbs) await db.manager.closeAll()
    }
  })
})

test.group('API surface', () => {
  test('completeReceipt is internal', ({ assert }) => {
    assert.notProperty(api, 'completeReceipt')
  })

  test('two Lucid connections on the same SQLite file are refused', async ({ assert }) => {
    const { db, file } = await createDatabase()
    db.manager.add('second', {
      client: 'better-sqlite3',
      connection: { filename: file },
      useNullAsDefault: true,
    })
    const { operation } = makeNoteOperation()
    await addProof(db.connection(), 'p1')
    await requestDeduplicator.execute(db.connection(), operation, {
      ...makeOperationInput(1),
      authorization: { proofToken: 'p1' },
    })
    await assert.rejects(
      () => requestDeduplicator.execute(db.connection('second'), operation, makeOperationInput(2)),
      RuntimeException
    )
    await assert.rejects(
      () => requestDeduplicator.pruneReceipts(db.connection('second'), { olderThan: new Date() }),
      RuntimeException
    )
  })
})
