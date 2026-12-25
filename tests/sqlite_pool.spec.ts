import { RuntimeException } from '@adonisjs/core/exceptions'
import { test } from '@japa/runner'
import BetterSqlite3 from 'better-sqlite3'
import { AppFactory } from '@adonisjs/core/factories/app'
import { LoggerFactory } from '@adonisjs/core/factories/logger'
import { Emitter } from '@adonisjs/core/events'
import { Database } from '@adonisjs/lucid/database'
import { requestDeduplicator } from '../index.ts'
import {
  addProof,
  awaitWithDeadline,
  errors,
  makeSignal,
  createDatabase,
  makeOperationInput,
  makeNoteOperation,
  listReceipts,
} from './helpers.ts'

/** The pool knex actually built, to prove the check agrees with it. */
const readMaximumPoolConnectionCount = (client: unknown) =>
  (client as { getWriteClient(): { client: { pool: { max: number } } } }).getWriteClient().client
    .pool.max

test.group('SQLite pool rule', () => {
  const allowed = [
    { name: 'no pool config', pool: undefined },
    { name: 'pool without max', pool: { min: 0 } },
    { name: 'pool max 1', pool: { max: 1 } },
  ]
  for (const { name, pool } of allowed) {
    test(`allowed: ${name} (knex builds one connection)`, async ({ assert }) => {
      const { client } = await createDatabase(pool)
      const { operation } = makeNoteOperation()
      await addProof(client, 'p1')
      assert.equal(readMaximumPoolConnectionCount(client), 1)
      const outcome = await requestDeduplicator.execute(client, operation, {
        ...makeOperationInput(1),
        authorization: { proofToken: 'p1' },
      })
      assert.isFalse(outcome.replayed)
    })
  }

  test('refused: pool max 2, on both owners, before any authorisation callback runs', async ({
    assert,
  }) => {
    const { client } = await createDatabase({ max: 2 })
    const { operation, calls } = makeNoteOperation()
    assert.equal(readMaximumPoolConnectionCount(client), 2)
    await assert.rejects(
      () => requestDeduplicator.execute(client, operation, makeOperationInput(1)),
      RuntimeException
    )
    await assert.rejects(
      () =>
        client.transaction((trx) =>
          requestDeduplicator.executeIn(trx, operation, makeOperationInput(1))
        ),
      RuntimeException
    )
    assert.equal(calls.access, 0)
  })

  test('accepts a pooled pg connection config before connecting', async ({ assert }) => {
    const app = new AppFactory().create(new URL('file:///tmp/'), () => {})
    const db = new Database(
      {
        connection: 'pg',
        connections: {
          pg: {
            client: 'pg',
            connection: { host: '127.0.0.1', port: 1, user: 'none', database: 'none' },
            pool: { min: 0, max: 10 },
          },
        },
      },
      new LoggerFactory().create(),
      new Emitter(app)
    )
    try {
      const client = db.connection()
      assert.equal(client.dialect.name, 'postgres')
      assert.doesNotThrow(() => requestDeduplicator.assertSupportedConnection(client))
    } finally {
      await db.manager.closeAll()
    }
  })
})

test.group('SQLite writer lock', () => {
  test('another process committing between access check and reservation cannot break it', async ({
    assert,
  }) => {
    const { client, file } = await createDatabase()
    const { operation, hooks } = makeNoteOperation()
    await addProof(client, 'p1')
    // Stands in for another process (an ace command, a cron) writing to the same file.
    const other = new BetterSqlite3(file, { timeout: 0 })
    let otherWrite = 'not attempted'
    hooks.afterAccess = () => {
      try {
        other.prepare("insert into notes (scope_id, body) values ('s1', 'other process')").run()
        otherWrite = 'committed'
      } catch (error) {
        otherWrite = (error as { code: string }).code
      }
    }
    try {
      const outcome = await requestDeduplicator.execute(client, operation, {
        ...makeOperationInput(1),
        authorization: { proofToken: 'p1' },
      })
      assert.isFalse(outcome.replayed)
      assert.equal(otherWrite, 'SQLITE_BUSY')
      assert.lengthOf(await listReceipts(client), 1)
    } finally {
      other.close()
    }
  })
})

test.group('concurrent duplicates', () => {
  for (const payload of ['matching', 'different'] as const) {
    test(`one writer serializes the same keys with a ${payload} payload`, async ({ assert }) => {
      const { client } = await createDatabase({ max: 1 })
      const { operation, calls, hooks } = makeNoteOperation()
      await addProof(client, 'first-proof')
      await addProof(client, 'unused-proof')
      const inWork = makeSignal()
      const release = makeSignal()
      hooks.beforeWork = async () => {
        inWork.fire()
        await release.fired
      }
      const input = { ...makeOperationInput(1), authorization: { proofToken: 'first-proof' } }
      const first = requestDeduplicator.execute(client, operation, input)
      const queued = makeSignal()
      const pool = client.getWriteClient().client.pool
      const compete = async () => {
        await awaitWithDeadline(Promise.race([inWork.fired, first]))
        // The second transaction must request the single writer before the first can finish.
        pool.on('acquireRequest', queued.fire)
        try {
          const second = requestDeduplicator.execute(client, operation, {
            ...input,
            payload: payload === 'matching' ? input.payload : { body: 'Private replacement' },
            authorization: { proofToken: 'unused-proof' },
          })
          const settled = Promise.allSettled([second])
          await awaitWithDeadline(queued.fired)
          release.fire()
          const [outcome] = await settled
          if (payload === 'matching') {
            assert.deepEqual(outcome, {
              status: 'fulfilled',
              value: { replayed: true, result: { noteId: 1 } },
            })
          } else {
            if (outcome.status !== 'rejected') throw new Error('Expected a conflicting payload')
            assert.instanceOf(outcome.reason, errors.E_DUPLICATE_REQUEST_CONFLICT)
            assert.equal(outcome.reason.code, 'E_DUPLICATE_REQUEST_CONFLICT')
            assert.equal(outcome.reason.status, 409)
          }
        } finally {
          pool.removeListener('acquireRequest', queued.fire)
          release.fire()
        }
      }
      const [created] = await Promise.all([first, compete()])
      assert.deepEqual(created, { replayed: false, result: { noteId: 1 } })
      assert.equal(calls.work, 1)
      assert.equal(calls.replay, payload === 'matching' ? 1 : 0)
      assert.equal(calls.parse, 1)
      assert.deepEqual(await client.from('notes').select('body'), [{ body: input.payload.body }])
      const receipts = await listReceipts(client)
      assert.lengthOf(receipts, 1)
      assert.equal(receipts[0].state, 'completed')
      assert.notInclude(JSON.stringify(receipts), 'first-proof')
      assert.notInclude(JSON.stringify(receipts), 'unused-proof')
      assert.sameDeepMembers(await client.from('proofs').select('token', 'used'), [
        { token: 'first-proof', used: 1 },
        { token: 'unused-proof', used: 0 },
      ])
    })
  }
})
