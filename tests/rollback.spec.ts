import { test } from '@japa/runner'
import { requestDeduplicator } from '../index.ts'
import { internalHooks } from '../src/receipts.ts'
import {
  addProof,
  makeAuthorizedOperationInput,
  listReceiptStates,
  countRows,
  createDatabase,
  makeOperationInput,
  makeNamedOperation,
  makeNoteOperation,
  listReceipts,
  makeSignal,
  awaitWithDeadline,
  readOutcomeCode,
} from './helpers.ts'

test.group('a failed execute never leaves a pending row', () => {
  test('a host that swallows the error and commits keeps nothing from the attempt', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const { operation, hooks } = makeNoteOperation()
    await addProof(client, 'p1')
    hooks.afterWork = () => {
      throw new Error('after the side effect')
    }
    await client.transaction(async (trx) => {
      const swallowed = await requestDeduplicator
        .executeIn(trx, operation, {
          ...makeOperationInput(1),
          authorization: { proofToken: 'p1' },
        })
        .catch(() => null)
      assert.isNull(swallowed)
      await trx.table('notes').insert({ scope_id: 's1', body: 'host write' })
    })
    assert.lengthOf(await listReceipts(client), 0)
    assert.equal(await countRows(client, 'notes'), 1)
    const proof = await client.from('proofs').where('token', 'p1').first()
    assert.equal(proof.used, 0)

    hooks.afterWork = undefined
    const retry = await requestDeduplicator.execute(client, operation, {
      ...makeOperationInput(1),
      authorization: { proofToken: 'p1' },
    })
    assert.isFalse(retry.replayed)
  })

  test('a frozen error from work with an open child still rolls the operation back', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const { operation, hooks } = makeNoteOperation()
    for (const sequenceNumber of [1, 2]) await addProof(client, `p${sequenceNumber}`)
    let pending: Promise<unknown> = Promise.resolve()
    hooks.afterWork = ({ trx }) => {
      pending = requestDeduplicator.executeIn(trx, operation, {
        ...makeOperationInput(2),
        authorization: { proofToken: 'p2' },
      })
      // A cause cannot be attached to this error; the rollback must still run.
      throw Object.freeze(new Error('frozen'))
    }
    await client.transaction(async (trx) => {
      const error = await requestDeduplicator
        .executeIn(trx, operation, {
          ...makeOperationInput(1),
          authorization: { proofToken: 'p1' },
        })
        .then(
          () => 'resolved',
          (reason: Error) => reason.message
        )
      assert.equal(error, 'frozen')
      await trx.table('notes').insert({ scope_id: 's1', body: 'host write' })
    })
    await Promise.allSettled([pending])
    assert.lengthOf(await listReceipts(client), 0)
    assert.equal(await countRows(client, 'notes'), 1)
  })
})

test.group('cleanup never masks the original error', () => {
  test('a throwing unwind hook lets the child settle and keeps the original failure', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const parent = makeNamedOperation('notes.parent')
    const child = makeNamedOperation('notes.child')
    const childInWork = makeSignal()
    const release = makeSignal()
    const originalFailure = new Error('parent work failed')
    const hookFailure = new Error('unwind hook failed')
    const input = (sequenceNumber: number) => ({
      ...makeAuthorizedOperationInput(sequenceNumber),
      actorId: 'barbara-gordon',
    })
    await client
      .table('memberships')
      .insert({ scope_id: 's1', user_id: 'barbara-gordon', role: 'owner' })
    for (const token of ['p1', 'p2']) await addProof(client, token, 'barbara-gordon')
    let childResult: Promise<PromiseSettledResult<unknown>[]> | undefined
    let childFinishedWork = false
    let unwindCalls = 0
    child.hooks.beforeWork = async () => {
      childInWork.fire()
      await release.fired
    }
    child.hooks.afterWork = () => {
      childFinishedWork = true
    }
    parent.hooks.afterWork = async ({ trx }) => {
      childResult = Promise.allSettled([
        requestDeduplicator.executeIn(trx, child.operation, input(2)),
      ])
      await Promise.race([
        childInWork.fired,
        childResult.then(([outcome]) => {
          throw new Error('Child settled before reaching work', { cause: outcome })
        }),
      ])
      throw originalFailure
    }
    using hooks = internalHooks.scope({
      onUnwind() {
        if (++unwindCalls === 1) {
          release.fire()
          throw hookFailure
        }
      },
    })
    const results = await awaitWithDeadline(
      client.transaction(async (trx) => {
        const [parentOutcome] = await Promise.allSettled([
          hooks.run(() => requestDeduplicator.executeIn(trx, parent.operation, input(1))),
        ])
        try {
          assert.strictEqual(
            parentOutcome.status === 'rejected' && parentOutcome.reason,
            originalFailure
          )
          assert.isTrue(childFinishedWork)
          const [childOutcome] = (await childResult) ?? []
          assert.equal(readOutcomeCode(childOutcome), 'E_UNAWAITED_NESTED_OPERATION')
          assert.strictEqual(
            originalFailure.cause,
            childOutcome.status === 'rejected' && childOutcome.reason
          )
          await trx.table('notes').insert({ scope_id: 's1', body: 'host write' })
        } finally {
          release.fire()
          await childResult
        }
        return await trx.from('notes').select('body')
      })
    )
    assert.deepEqual(results, [{ body: 'host write' }])
    assert.deepEqual(await client.from('notes').select('body'), results)
    assert.deepEqual(await listReceiptStates(client), [])
  })

  test('disposed hook scopes ignore late work and leave independent scopes active', async ({
    assert,
  }) => {
    const release = makeSignal()
    const calls: string[] = []
    using other = internalHooks.scope({
      onClosing: () => {
        calls.push('other')
      },
    })
    let pending: Promise<void>
    {
      using first = internalHooks.scope({
        onClosing: () => {
          calls.push('first')
        },
      })
      pending = first.run(async () => {
        internalHooks.emitClosing()
        await release.fired
        internalHooks.emitClosing()
      })
      other.run(() => internalHooks.emitClosing())
      internalHooks.emitClosing()
    }
    release.fire()
    await pending
    other.run(() => internalHooks.emitClosing())
    assert.deepEqual(calls, ['first', 'other', 'other'])
  })

  test('a transaction SQLite already rolled back rethrows the original error', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    await addProof(client, 'p1')
    await client.table('notes').insert({ id: 99, scope_id: 's1', body: 'existing' })
    const { operation, hooks } = makeNoteOperation()
    hooks.afterWork = async ({ trx }) => {
      await trx.rawQuery(
        `INSERT OR ROLLBACK INTO notes (id, scope_id, body) VALUES (99, 's1', 'x')`
      )
    }
    const trx = await client.transaction()
    let caught: (Error & { code?: string }) | undefined
    try {
      await awaitWithDeadline(
        requestDeduplicator.executeIn(trx, operation, makeAuthorizedOperationInput(1))
      )
    } catch (error) {
      caught = error as Error & { code?: string }
    } finally {
      await trx.rollback().catch(() => null)
    }
    assert.match(caught?.code ?? '', /^SQLITE_CONSTRAINT/)
    assert.match(String((caught?.cause as Error | undefined)?.message), /no such savepoint/)
    assert.lengthOf(await listReceipts(client), 0)
  })
})

test.group('an aborted child never commits without its receipt', () => {
  /**
   * Parent work: Promise.all of a child operation held in its `work` and a validation that rejects
   * once the child is there. The child resumes, and writes, only after the parent has aborted it.
   */
  function probe() {
    const parent = makeNamedOperation('notes.parent')
    const child = makeNamedOperation('notes.child')
    const next = makeNamedOperation('notes.next')
    const childInWork = makeSignal()
    const release = makeSignal()
    const state = { childSettled: false, childSettledWhenNextRan: false }
    let childRun: Promise<unknown> = Promise.resolve()
    child.hooks.beforeWork = async () => {
      childInWork.fire()
      await release.fired
    }
    next.hooks.afterWork = () => {
      state.childSettledWhenNextRan = state.childSettled
    }
    parent.hooks.afterWork = async ({ trx }) => {
      childRun = requestDeduplicator.executeIn(
        trx,
        child.operation,
        makeAuthorizedOperationInput(2)
      )
      const settle = () => {
        state.childSettled = true
      }
      childRun.then(settle, settle)
      await Promise.all([
        childRun,
        childInWork.fired.then(() => {
          throw new Error('validation failed')
        }),
      ])
    }
    return {
      parent,
      child,
      next,
      state,
      release,
      childSettled: () => Promise.allSettled([childRun]),
    }
  }

  for (const waits of [true, false]) {
    test(`the host ${waits ? 'waits for the child, then runs' : 'immediately runs'} its next operation`, async ({
      assert,
    }) => {
      const { client } = await createDatabase()
      for (const sequenceNumber of [1, 2, 3]) await addProof(client, `p${sequenceNumber}`)
      const { parent, child, next, state, release, childSettled } = probe()
      using hooks = internalHooks.scope({ onUnwind: release.fire })
      let parentError = ''
      let parentCause: unknown
      await awaitWithDeadline(
        client.transaction(async (trx) => {
          parentError = await hooks
            .run(() =>
              requestDeduplicator.executeIn(trx, parent.operation, makeAuthorizedOperationInput(1))
            )
            .then(
              () => 'fulfilled',
              (error: Error) => {
                parentCause = error.cause
                return error.message
              }
            )
          if (waits) await childSettled()
          await requestDeduplicator.executeIn(trx, next.operation, makeAuthorizedOperationInput(3))
        })
      )
      assert.equal(parentError, 'validation failed')
      assert.equal((parentCause as { code?: string }).code, 'E_UNAWAITED_NESTED_OPERATION')
      // The parent waited for the child: it had settled before the next operation ran.
      assert.isTrue(state.childSettledWhenNextRan)
      assert.equal(child.calls.work, 1)
      // Only the next operation's note and receipt committed: no orphan note from the child.
      assert.deepEqual(await listReceiptStates(client), [['c3', 'completed']])
      assert.equal(await countRows(client, 'notes'), 1)
      const retry = await client.transaction((trx) =>
        requestDeduplicator.executeIn(trx, child.operation, makeAuthorizedOperationInput(2))
      )
      assert.isFalse(retry.replayed)
      assert.equal(child.calls.work, 2)
      assert.equal(await countRows(client, 'notes'), 2)
    })
  }

  test('an aborted child stops before its next authorisation callback or work', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    for (const sequenceNumber of [1, 2]) await addProof(client, `p${sequenceNumber}`)
    const parent = makeNamedOperation('notes.parent')
    const child = makeNamedOperation('notes.child')
    const inAccess = makeSignal()
    const release = makeSignal()
    // The child is inside authorizeAccess when the parent fails, and resumes once it is aborted.
    child.hooks.afterAccess = async () => {
      inAccess.fire()
      await release.fired
    }
    let childCode = ''
    parent.hooks.afterWork = async ({ trx }) => {
      const nested = requestDeduplicator
        .executeIn(trx, child.operation, makeAuthorizedOperationInput(2))
        .catch((error: { code?: string }) => {
          childCode = error.code ?? 'other'
        })
      await Promise.all([nested, inAccess.fired.then(() => Promise.reject(new Error('invalid')))])
    }
    using hooks = internalHooks.scope({ onUnwind: release.fire })
    await awaitWithDeadline(
      client.transaction((trx) =>
        hooks
          .run(() =>
            requestDeduplicator.executeIn(trx, parent.operation, makeAuthorizedOperationInput(1))
          )
          .catch(() => null)
      )
    )
    assert.equal(childCode, 'E_UNAWAITED_NESTED_OPERATION')
    assert.equal(child.calls.access, 1)
    assert.deepEqual(
      [child.calls.parse, child.calls.execute, child.calls.work, child.calls.replay],
      [0, 0, 0, 0]
    )
    assert.deepEqual(await listReceiptStates(client), [])
  })
})
