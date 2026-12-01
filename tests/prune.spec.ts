import { InvalidArgumentsException } from '@adonisjs/core/exceptions'
import { test } from '@japa/runner'
import { Worker } from 'node:worker_threads'
import { requestDeduplicator, RECEIPTS_TABLE, errors, type Operation } from '../index.ts'
import { ReceiptSchema } from '../src/receipt_schema.ts'
import {
  addProof,
  countRows,
  createDatabase,
  makeOperationInput,
  makeNoteOperation,
  listReceipts,
} from './helpers.ts'

const N = 30
async function seed(client: Parameters<typeof addProof>[0]) {
  for (let i = 1; i <= N; i++) await addProof(client, `p${i}`)
}
type Client = Awaited<ReturnType<typeof createDatabase>>['client']
type NoteOperation = ReturnType<typeof makeNoteOperation>['operation']
const runAll = (client: Client, operation: NoteOperation) =>
  Promise.all(
    Array.from({ length: N }, (_, i) =>
      requestDeduplicator.execute(client, operation, {
        ...makeOperationInput(i + 1),
        authorization: { proofToken: `p${i + 1}` },
      })
    )
  )

function seedCompletedReceipt(client: Client) {
  const operation: Operation<unknown, undefined, null> = {
    name: 'notes.prune',
    authorizeAccess() {},
    replayVisibility: 'covered-by-access',
    work: () => null,
  }
  return requestDeduplicator.execute(
    client,
    operation,
    makeOperationInput(1, { actorId: 'barbara-gordon' })
  )
}

test.group('pruneReceipts', () => {
  test('deletes completed receipts older than the cutoff only', async ({ assert }) => {
    const { client } = await createDatabase()
    const { operation } = makeNoteOperation()
    await addProof(client, 'p1')
    await addProof(client, 'p2')
    await addProof(client, 'p3')
    await requestDeduplicator.execute(client, operation, {
      ...makeOperationInput(1),
      authorization: { proofToken: 'p1' },
    })
    await requestDeduplicator.execute(client, operation, {
      ...makeOperationInput(2),
      authorization: { proofToken: 'p2' },
    })
    await client
      .from(RECEIPTS_TABLE)
      .where('command_id', 'c1')
      .update({ updated_at: '2020-01-01T00:00:00.000Z' })
    await client.table(RECEIPTS_TABLE).insert({
      id: 'stray',
      scope_id: 's1',
      command_id: 'stray',
      operation: 'x',
      request_key: 'stray',
      payload_hash: 'x',
      state: 'pending',
      result: null,
      created_at: '2020-01-01T00:00:00.000Z',
      updated_at: '2020-01-01T00:00:00.000Z',
    })

    assert.equal(
      await requestDeduplicator.pruneReceipts(client, {
        olderThan: new Date('2025-01-01T00:00:00Z'),
      }),
      1
    )
    const left = await listReceipts(client)
    assert.sameMembers(
      left.map((row) => row.command_id),
      ['c2', 'stray']
    )
    // A pruned identity is fresh again.
    const rerun = await requestDeduplicator.execute(client, operation, {
      ...makeOperationInput(1),
      authorization: { proofToken: 'p3' },
    })
    assert.isFalse(rerun.replayed)
  })

  test('rejects a caller-owned transaction and leaves its receipts untouched', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    await seedCompletedReceipt(client)
    await client.transaction(async (trx) => {
      await assert.rejects(
        () => requestDeduplicator.pruneReceipts(trx, { olderThan: new Date('2100-01-01') }),
        InvalidArgumentsException
      )
      assert.lengthOf(await listReceipts(trx), 1)
    })
    assert.lengthOf(await listReceipts(client), 1)
  })

  test('refuses to delete after a receipt index changes on a verified connection', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    await seedCompletedReceipt(client)
    await client.rawQuery('DROP INDEX request_receipts_operation_request_key_unique')

    await assert.rejects(
      () => requestDeduplicator.pruneReceipts(client, { olderThan: new Date('2100-01-01') }),
      errors.E_RECEIPT_SCHEMA
    )
    assert.lengthOf(await listReceipts(client), 1)
  })

  test('refuses to build the delete if the transaction ends after verifying the schema', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    await seedCompletedReceipt(client)
    const receipts = await listReceipts(client)
    assert.lengthOf(receipts, 1)
    const lockAndVerify = ReceiptSchema.prototype.lockAndVerify
    let endedAfterVerification = false
    let builtDelete = false
    ReceiptSchema.prototype.lockAndVerify = async function (trx, connection) {
      const version = await lockAndVerify.call(this, trx, connection)
      // Lucid refuses SQL on a completed transaction, so observe query construction as well.
      trx.from = new Proxy(trx.from, {
        apply(target, receiver, args) {
          builtDelete = true
          return Reflect.apply(target, receiver, args)
        },
      })
      await trx.rollback()
      endedAfterVerification = true
      return version
    }

    let result: unknown
    try {
      result = await requestDeduplicator
        .pruneReceipts(client, { olderThan: new Date('2100-01-01') })
        .catch((error: unknown) => error)
    } finally {
      ReceiptSchema.prototype.lockAndVerify = lockAndVerify
    }
    assert.isTrue(endedAfterVerification)
    assert.deepEqual(await listReceipts(client), receipts)
    assert.isFalse(builtDelete)
    assert.instanceOf(result, errors.E_TRANSACTION_LOST)
  })

  test('prune racing in-flight executes on the same pool never removes a pending row', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const { operation } = makeNoteOperation()
    await seed(client)
    const everything = { olderThan: new Date('2100-01-01T00:00:00Z') }
    const executes = runAll(client, operation)
    const prunes = Promise.all(
      Array.from({ length: N }, () => requestDeduplicator.pruneReceipts(client, everything))
    )
    // A deleted pending row would make completion throw E_RECEIPT_NOT_PENDING.
    const outcomes = await executes
    await prunes
    assert.isTrue(outcomes.every((outcome) => !outcome.replayed))
    assert.lengthOf(await client.from(RECEIPTS_TABLE).where('state', 'pending'), 0)
    assert.equal(await countRows(client, 'notes'), N)
  })

  test('prune with a past cutoff racing executes keeps every fresh receipt', async ({ assert }) => {
    const { client } = await createDatabase()
    const { operation } = makeNoteOperation()
    await seed(client)
    const cutoff = { olderThan: new Date(Date.now() - 1) }
    const [outcomes, deleted] = await Promise.all([
      runAll(client, operation),
      Promise.all(
        Array.from({ length: N }, () => requestDeduplicator.pruneReceipts(client, cutoff))
      ),
    ])
    assert.isTrue(outcomes.every((outcome) => !outcome.replayed))
    assert.equal(
      deleted.reduce((a, b) => a + b, 0),
      0
    )
    assert.lengthOf(await listReceipts(client), N)
  })

  test('prune from another connection (worker thread) racing executes', async ({ assert }) => {
    const { client, file } = await createDatabase()
    const { operation, hooks } = makeNoteOperation()
    await seed(client)
    const stop = new Int32Array(new SharedArrayBuffer(4))
    // [work started, work finished]: lets the worker see deduplicated work in flight.
    const flight = new Int32Array(new SharedArrayBuffer(8))
    hooks.beforeWork = () => void Atomics.add(flight, 0, 1)
    hooks.afterWork = () => void Atomics.add(flight, 1, 1)
    const worker = new Worker(new URL('fixtures/prune_worker.ts', import.meta.url), {
      workerData: { file, stop, flight },
      execArgv: ['--import=@poppinss/ts-exec'],
    })
    // Rejects on a startup error or a silent exit, so no waiter below can hang on a dead worker.
    const died = new Promise<never>((_, reject) => {
      worker.once('error', reject)
      worker.once('exit', (code) => reject(new Error(`prune worker exited with code ${code}`)))
    })
    died.catch(() => {})
    let ready!: () => void
    const isReady = new Promise<void>((resolve) => (ready = resolve))
    const report = new Promise<{ runs: number; deleted: number; overlapped: number }>((resolve) => {
      worker.on('message', (message) => (message === 'ready' ? ready() : resolve(message)))
    })
    let outcomes: Awaited<ReturnType<typeof runAll>>
    let result: Awaited<typeof report>
    try {
      await Promise.race([isReady, died])
      outcomes = await runAll(client, operation)
      Atomics.store(stop, 0, 1)
      result = await Promise.race([report, died])
    } finally {
      Atomics.store(stop, 0, 1)
      await worker.terminate()
    }
    const { runs, deleted, overlapped } = result
    // The worker kept pruning for the whole run, and a prune overlapped deduplicated work in flight.
    assert.isAbove(runs, 1)
    assert.isAbove(overlapped, 0)
    assert.isTrue(outcomes.every((outcome) => !outcome.replayed))
    assert.lengthOf(await client.from(RECEIPTS_TABLE).where('state', 'pending'), 0)
    assert.equal(await countRows(client, 'notes'), N)
    assert.isAtMost(deleted, N)
  }).timeout(30_000)
})
