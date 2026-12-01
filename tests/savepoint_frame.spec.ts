import { test } from '@japa/runner'
import { errors, requestDeduplicator } from '../index.ts'
import { OperationFrameTracker } from '../src/operation_frame_tracker.ts'
import { internalHooks } from '../src/receipts.ts'
import {
  addProof,
  awaitWithDeadline,
  countRows,
  createDatabase,
  listReceiptStates,
  makeAuthorizedOperationInput,
  makeNamedOperation,
  makeSignal,
  readOutcomeCode,
} from './helpers.ts'

const clarkInput = (sequenceNumber: number) => ({
  ...makeAuthorizedOperationInput(sequenceNumber),
  actorId: 'clark-kent',
})

async function prepareOperations() {
  const { client } = await createDatabase()
  await client.table('memberships').insert({ scope_id: 's1', user_id: 'clark-kent', role: 'owner' })
  for (const token of ['p1', 'p2']) await addProof(client, token, 'clark-kent')
  return {
    client,
    parent: makeNamedOperation('notes.parent'),
    child: makeNamedOperation('notes.child'),
  }
}

test.group('savepoint frame outcomes', (group) => {
  group.each.teardown(() => {
    internalHooks.onClosing = undefined
    internalHooks.onUnwind = undefined
  })

  test('a frame cannot release a savepoint before opening it or advance after retirement', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    await client.transaction(async (trx) => {
      const frames = new OperationFrameTracker()
      const frame = frames.claim(trx)
      assert.throws(
        () => frames.advance(frame, 'releaseSavepoint'),
        errors.E_INVALID_OPERATION_FRAME_TRANSITION
      )
      frames.release(frame)
      assert.throws(
        () => frames.advance(frame, 'bind'),
        errors.E_INVALID_OPERATION_FRAME_TRANSITION
      )
    })
  })

  test('a child aborted while its savepoint release settles rejects without rolling back twice', async ({
    assert,
  }) => {
    const { client, parent, child } = await prepareOperations()
    const releasedInSQLite = makeSignal()
    const deliverRelease = makeSignal()
    const rolledBack: string[] = []
    let childResult: Promise<PromiseSettledResult<unknown>[]> | undefined
    const parentError = new Error('Parent notes operation failed')

    internalHooks.onUnwind = deliverRelease.fire
    const [parentOutcome, childOutcome] = await awaitWithDeadline(
      client.transaction(async (trx) => {
        const rawQuery = trx.rawQuery.bind(trx)
        // Execute the release in SQLite, then hold its completion until the parent starts unwinding.
        trx.rawQuery = new Proxy(rawQuery, {
          apply(target, receiver, args) {
            const sql = String(args[0])
            const query = Reflect.apply(target, receiver, args)
            if (sql.startsWith('ROLLBACK TO SAVEPOINT ')) rolledBack.push(sql)
            if (sql.startsWith('RELEASE SAVEPOINT ') && rolledBack.length === 0) {
              return Promise.resolve(query).then(async (result) => {
                releasedInSQLite.fire()
                await deliverRelease.fired
                return result
              })
            }
            return query
          },
        })
        try {
          parent.hooks.afterWork = async () => {
            childResult = Promise.allSettled([
              requestDeduplicator.executeIn(trx, child.operation, clarkInput(2)),
            ])
            await Promise.race([
              releasedInSQLite.fired,
              childResult.then(([outcome]) => {
                throw new Error('Child settled before its release was held', { cause: outcome })
              }),
            ])
            throw parentError
          }
          const parentResult = await Promise.allSettled([
            requestDeduplicator.executeIn(trx, parent.operation, clarkInput(1)),
          ])
          return [...parentResult, ...((await childResult) ?? [])]
        } finally {
          trx.rawQuery = rawQuery
          deliverRelease.fire()
        }
      })
    )

    assert.deepEqual([parentOutcome, childOutcome].map(readOutcomeCode), [
      parentError.message,
      'E_UNAWAITED_NESTED_OPERATION',
    ])
    if (childOutcome.status === 'rejected')
      assert.strictEqual(parentError.cause, childOutcome.reason)
    assert.lengthOf(rolledBack, 1)
    assert.deepEqual(await listReceiptStates(client), [])
    assert.equal(await countRows(client, 'notes'), 0)
    const retry = await requestDeduplicator.execute(client, child.operation, clarkInput(2))
    assert.isFalse(retry.replayed)
  })

  test('an unredacted replay aborted during authorization never enters closing', async ({
    assert,
  }) => {
    const { client, parent, child } = await prepareOperations()
    await requestDeduplicator.execute(client, child.operation, clarkInput(2))
    const replayAuthorized = makeSignal()
    const deliverAuthorization = makeSignal()
    let childResult: Promise<PromiseSettledResult<unknown>[]> | undefined
    let closingCalls = 0

    child.hooks.afterReplay = async () => {
      replayAuthorized.fire()
      await deliverAuthorization.fired
    }
    parent.hooks.afterWork = async ({ trx }) => {
      childResult = Promise.allSettled([
        requestDeduplicator.executeIn(trx, child.operation, clarkInput(2)),
      ])
      await Promise.race([
        replayAuthorized.fired,
        childResult.then(([outcome]) => {
          throw new Error('Child settled before replay authorization was held', { cause: outcome })
        }),
      ])
      throw new Error('Parent notes operation failed')
    }
    internalHooks.onClosing = () => {
      closingCalls++
    }
    internalHooks.onUnwind = deliverAuthorization.fire

    const outcomes = await awaitWithDeadline(
      client.transaction(async (trx) => {
        const parentResult = await Promise.allSettled([
          requestDeduplicator.executeIn(trx, parent.operation, clarkInput(1)),
        ])
        return [...parentResult, ...((await childResult) ?? [])]
      })
    )

    assert.deepEqual(outcomes.map(readOutcomeCode), [
      'Parent notes operation failed',
      'E_UNAWAITED_NESTED_OPERATION',
    ])
    assert.equal(closingCalls, 0)
    assert.equal(child.calls.replay, 1)
    assert.deepEqual(await listReceiptStates(client), [['c2', 'completed']])
    assert.equal(await countRows(client, 'notes'), 1)
  })

  const statementFailures = [
    { command: 'SAVEPOINT ', description: 'a failed SAVEPOINT' },
    { command: 'RELEASE SAVEPOINT ', description: 'a failed RELEASE SAVEPOINT' },
    {
      command: 'RELEASE SAVEPOINT ',
      description: 'a failed RELEASE SAVEPOINT with an unreadable error code',
      unreadableCode: true,
    },
  ]
  for (const { command, description, unreadableCode } of statementFailures) {
    test(`${description} lets the host catch the error and commit unrelated work`, async ({
      assert,
    }) => {
      const { client, parent } = await prepareOperations()
      const originalError = new Error(`${command.trim()} failed`)
      if (unreadableCode) {
        Object.defineProperty(originalError, 'code', {
          get() {
            throw new Error('Cannot read the driver error code')
          },
        })
      }
      const rollbacks: string[] = []
      let failed = false

      const outcome = await client.transaction(async (trx) => {
        const rawQuery = trx.rawQuery.bind(trx)
        trx.rawQuery = new Proxy(rawQuery, {
          apply(target, receiver, args) {
            const sql = String(args[0])
            if (sql.startsWith(command) && !failed) {
              failed = true
              return Promise.reject(originalError)
            }
            if (sql.startsWith('ROLLBACK TO SAVEPOINT ')) rollbacks.push(sql)
            return Reflect.apply(target, receiver, args)
          },
        })
        try {
          const failure: unknown = await requestDeduplicator
            .executeIn(trx, parent.operation, clarkInput(1))
            .catch((error: unknown) => error)
          await trx.table('notes').insert({ scope_id: 's1', body: 'Host note' })
          return failure
        } finally {
          trx.rawQuery = rawQuery
        }
      })

      assert.isTrue(outcome === originalError, 'The host receives the original driver error')
      assert.deepEqual(await listReceiptStates(client), [])
      const notes = await client.from('notes').select('body')
      assert.deepEqual(notes, [{ body: 'Host note' }])
      assert.lengthOf(rollbacks, command === 'SAVEPOINT ' ? 0 : 1)
      assert.equal(parent.calls.work, command === 'SAVEPOINT ' ? 0 : 1)
      const retry = await requestDeduplicator.execute(client, parent.operation, clarkInput(1))
      assert.isFalse(retry.replayed)
    })
  }

  test('SQLite reporting the savepoint missing skips a redundant rollback', async ({ assert }) => {
    const { client, parent } = await prepareOperations()
    const rollbacks: string[] = []

    const [outcome] = await client.transaction(async (trx) => {
      const rawQuery = trx.rawQuery.bind(trx)
      trx.rawQuery = new Proxy(rawQuery, {
        apply(target, receiver, args) {
          const sql = String(args[0])
          if (sql.startsWith('ROLLBACK TO SAVEPOINT ')) rollbacks.push(sql)
          if (!sql.startsWith('RELEASE SAVEPOINT ') || rollbacks.length > 0) {
            return Reflect.apply(target, receiver, args)
          }
          // Remove the operation's work and its savepoint before SQLite handles the release.
          return (async () => {
            await rawQuery(sql.replace('RELEASE', 'ROLLBACK TO'))
            await rawQuery(sql)
            return rawQuery(sql)
          })()
        },
      })
      try {
        return await Promise.allSettled([
          requestDeduplicator.executeIn(trx, parent.operation, clarkInput(1)),
        ])
      } finally {
        trx.rawQuery = rawQuery
      }
    })

    assert.equal(readOutcomeCode(outcome), 'SQLITE_ERROR')
    if (outcome.status === 'rejected') assert.match(outcome.reason.message, /no such savepoint/)
    assert.lengthOf(rollbacks, 0)
    assert.deepEqual(await listReceiptStates(client), [])
    assert.equal(await countRows(client, 'notes'), 0)
  })
})
