import { InvalidArgumentsException } from '@adonisjs/core/exceptions'
import { test } from '@japa/runner'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { requestDeduplicator } from '../index.ts'
import { completeReceipt } from '../src/receipts.ts'
import {
  addProof,
  countRows,
  createDatabase,
  errors,
  makeOperationInput,
  makeNoteOperation,
  listReceipts,
} from './helpers.ts'

test.group('transaction owners', () => {
  test('executeIn runs inside a host-owned transaction', async ({ assert }) => {
    const { client } = await createDatabase()
    const { operation } = makeNoteOperation()
    await addProof(client, 'p1')
    const outcome = await client.transaction((trx) =>
      requestDeduplicator.executeIn(trx, operation, {
        ...makeOperationInput(1),
        authorization: { proofToken: 'p1' },
      })
    )
    assert.isFalse(outcome.replayed)
  })

  test('executeIn refuses a non-transaction client', async ({ assert }) => {
    const { client } = await createDatabase()
    const { operation } = makeNoteOperation()
    await assert.rejects(
      () => requestDeduplicator.executeIn(client as never, operation, makeOperationInput(1)),
      InvalidArgumentsException
    )
  })

  test('execute refuses to run inside another owner', async ({ assert }) => {
    const { client } = await createDatabase()
    const { operation, calls } = makeNoteOperation()
    await assert.rejects(
      () =>
        client.transaction((trx) =>
          requestDeduplicator.execute(trx as never, operation, makeOperationInput(1))
        ),
      InvalidArgumentsException
    )
    assert.equal(calls.access, 0)
  })

  test("managed methods name Lucid's global test transaction when they refuse it", async ({
    assert,
  }) => {
    const { db } = await createDatabase()
    const { operation, calls } = makeNoteOperation()
    await db.beginGlobalTransaction()
    try {
      // Under a global transaction, db.connection() returns the transaction client.
      const client = db.connection()
      assert.isTrue(client.isTransaction)
      const refusals = [
        () => requestDeduplicator.execute(client, operation, makeOperationInput(1)),
        () => requestDeduplicator.pruneReceipts(client, { olderThan: new Date() }),
        () =>
          requestDeduplicator.recoverPendingReceipt(client, 'c0d0a4af-6515-49ac-8bd6-a9d31524658b'),
      ]
      for (const refuse of refusals) {
        const error = await refuse().catch((caught: unknown) => caught)
        assert.instanceOf(error, InvalidArgumentsException)
        assert.match((error as Error).message, /global test transaction/)
      }
    } finally {
      await db.rollbackGlobalTransaction()
    }
    assert.deepInclude(calls, { parse: 0, access: 0, work: 0 })
  })

  test('an owner that reruns the callback starts clean: no pending row survives', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const { operation, calls, hooks } = makeNoteOperation()
    await addProof(client, 'p1')
    // Stand-in for Account Kit withCurrent: roll back the first attempt, then rerun the callback.
    let attempt = 0
    hooks.beforeWork = () => {
      if (++attempt === 1) throw Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' })
    }
    const callback = (trx: TransactionClientContract) =>
      requestDeduplicator.executeIn(trx, operation, {
        ...makeOperationInput(1),
        authorization: { proofToken: 'p1' },
      })
    await assert.rejects(() => client.transaction(callback), 'busy')
    const outcome = await client.transaction(callback)
    assert.isFalse(outcome.replayed)
    assert.deepInclude(calls, { parse: 2, execute: 2, work: 2 })
    assert.equal(await countRows(client, 'notes'), 1)
    const rows = await listReceipts(client)
    assert.lengthOf(rows, 1)
    assert.equal(rows[0].state, 'completed')
  })

  test('re-entering an operation from its own work (context.trx) is in progress', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const { operation, hooks } = makeNoteOperation()
    await addProof(client, 'p1')
    await client.transaction(async (trx) => {
      hooks.beforeWork = async (context) => {
        hooks.beforeWork = undefined
        await assert.rejects(
          () => requestDeduplicator.executeIn(context.trx, operation, makeOperationInput(1)),
          errors.E_DUPLICATE_REQUEST_IN_PROGRESS
        )
      }
      await requestDeduplicator.executeIn(trx, operation, {
        ...makeOperationInput(1),
        authorization: { proofToken: 'p1' },
      })
    })
    assert.plan(1)
  })
})

test.group('completion', () => {
  test('completing an already completed receipt throws', async ({ assert }) => {
    const { client } = await createDatabase()
    const { operation } = makeNoteOperation()
    await addProof(client, 'p1')
    await requestDeduplicator.execute(client, operation, {
      ...makeOperationInput(1),
      authorization: { proofToken: 'p1' },
    })
    await assert.rejects(
      () =>
        client.transaction((trx) =>
          completeReceipt(trx, {
            namespace: JSON.stringify(['notes.add', 'alice']),
            commandId: 'c1',
            serialized: '{"noteId":99}',
          })
        ),
      errors.E_RECEIPT_NOT_PENDING
    )
    const replay = await requestDeduplicator.execute(client, operation, makeOperationInput(1))
    assert.deepEqual(replay.result, { noteId: 1 })
  })

  test('completing a missing receipt throws', async ({ assert }) => {
    const { client } = await createDatabase()
    await assert.rejects(
      () =>
        client.transaction((trx) =>
          completeReceipt(trx, {
            namespace: JSON.stringify(['notes.add', 'alice']),
            commandId: 'missing',
            serialized: '{}',
          })
        ),
      errors.E_RECEIPT_NOT_PENDING
    )
  })
})
