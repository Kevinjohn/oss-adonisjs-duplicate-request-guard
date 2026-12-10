import { InvalidArgumentsException } from '@adonisjs/core/exceptions'
import { test } from '@japa/runner'
import BetterSqlite3 from 'better-sqlite3'
import { RECEIPTS_TABLE, requestDeduplicator, errors, type Operation } from '../index.ts'
import { countRows, createDatabase, listReceipts, makeOperationInput } from './helpers.ts'

const operation: Operation<unknown, undefined, string> = {
  name: 'notes.recover',
  authorizeAccess() {},
  replayVisibility: 'covered-by-access',
  async work({ trx, scopeId }) {
    await trx.table('notes').insert({ scope_id: scopeId, body: 'Gotham' })
    return 'Gotham'
  },
}

test.group('recoverPendingReceipt', () => {
  test('recovers the selected receipt after an early host commit and runs the retry once', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const blocked = makeOperationInput(1, { actorId: 'barbara-gordon' })
    const unrelated = makeOperationInput(2, { actorId: 'cassandra-cain' })
    const complete = makeOperationInput(3, { actorId: 'stephanie-brown' })
    const earlyCommit = {
      ...operation,
      async authorizeExecute({ trx }: Parameters<typeof operation.work>[0]) {
        await trx.commit()
      },
    }

    for (const input of [blocked, unrelated]) {
      const trx = await client.transaction()
      try {
        await assert.rejects(
          () => requestDeduplicator.executeIn(trx, earlyCommit, input),
          errors.E_TRANSACTION_LOST
        )
      } finally {
        if (!trx.isCompleted) await trx.rollback()
      }
    }
    assert.equal(await countRows(client, 'notes'), 0)
    assert.equal(
      await requestDeduplicator.pruneReceipts(client, { olderThan: new Date('2100-01-01') }),
      0
    )
    const completed = await requestDeduplicator.execute(client, operation, complete)
    const receipts = await listReceipts(client)
    assert.lengthOf(receipts, 3)
    const [{ id: orphanId, state: orphanState, result: orphanResult }] = await client
      .from(RECEIPTS_TABLE)
      .where('command_id', blocked.requestIdentity.commandId)
      .select('id', 'state', 'result')
    assert.equal(orphanState, 'pending')
    assert.isNull(orphanResult)
    await assert.rejects(
      () => requestDeduplicator.execute(client, operation, blocked),
      errors.E_DUPLICATE_REQUEST_IN_PROGRESS
    )
    await assert.rejects(
      () => requestDeduplicator.execute(client, operation, { ...blocked, payload: 'different' }),
      errors.E_DUPLICATE_REQUEST_CONFLICT
    )
    assert.isTrue(await requestDeduplicator.recoverPendingReceipt(client, String(orphanId)))
    assert.isFalse(await requestDeduplicator.recoverPendingReceipt(client, String(orphanId)))
    assert.sameDeepMembers(
      await listReceipts(client),
      receipts.filter((receipt) => receipt.id !== orphanId)
    )
    assert.deepEqual(await requestDeduplicator.execute(client, operation, blocked), completed)
    assert.deepEqual(await requestDeduplicator.execute(client, operation, blocked), {
      ...completed,
      replayed: true,
    })
    assert.deepEqual(await requestDeduplicator.execute(client, operation, complete), {
      ...completed,
      replayed: true,
    })
    assert.equal(await countRows(client, 'notes'), 2)
  })

  test('rolls back ambiguous IDs in a compatible SQLite receipt table without a primary key', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    await client.rawQuery(
      'CREATE TABLE replacement_receipts AS SELECT * FROM request_receipts WHERE 0'
    )
    await client.rawQuery('DROP TABLE request_receipts')
    await client.rawQuery('ALTER TABLE replacement_receipts RENAME TO request_receipts')
    await client.rawQuery(
      'CREATE UNIQUE INDEX receipt_command ON request_receipts (operation COLLATE BINARY, command_id COLLATE BINARY)'
    )
    await client.rawQuery(
      'CREATE UNIQUE INDEX receipt_key ON request_receipts (operation COLLATE BINARY, request_key COLLATE BINARY)'
    )
    await client.rawQuery(`
      INSERT INTO request_receipts
        (id, scope_id, command_id, operation, request_key, payload_hash, state, result, created_at, updated_at)
      VALUES
        ('duplicate', 'scope', 'first', 'operation', 'key-1', 'hash', 'pending', NULL, '2000-01-01', '2000-01-01'),
        ('duplicate', 'scope', 'second', 'operation', 'key-2', 'hash', 'pending', NULL, '2000-01-01', '2000-01-01')
    `)
    await assert.rejects(
      () => requestDeduplicator.recoverPendingReceipt(client, 'duplicate'),
      /Multiple eligible pending receipts share the recovery ID/
    )
    assert.equal(await countRows(client, RECEIPTS_TABLE), 2)
    await client.from(RECEIPTS_TABLE).where('command_id', 'second').delete()
    assert.isTrue(await requestDeduplicator.recoverPendingReceipt(client, 'duplicate'))
    assert.equal(await countRows(client, RECEIPTS_TABLE), 0)
  })

  test('waits for the pooled operation and leaves its completed receipt replayable', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const input = makeOperationInput(1, { actorId: 'dick-grayson' })
    let recover: Promise<boolean> | undefined
    const first = await requestDeduplicator.execute(
      client,
      {
        ...operation,
        async work(context, authorization) {
          const [{ id, state }] = await listReceipts(context.trx)
          assert.equal(state, 'pending')
          await assert.rejects(
            () => requestDeduplicator.recoverPendingReceipt(context.trx, String(id)),
            InvalidArgumentsException
          )
          // The maintenance transaction queues while this callback still holds the only lease.
          recover = requestDeduplicator.recoverPendingReceipt(client, String(id))
          return operation.work(context, authorization)
        },
      },
      input
    )
    assert.isFalse(await recover)
    assert.deepEqual(await requestDeduplicator.execute(client, operation, input), {
      ...first,
      replayed: true,
    })
    assert.equal(await countRows(client, 'notes'), 1)
  })

  test('requires SQLite writer ownership before removing an orphan', async ({ assert }) => {
    const { client, file } = await createDatabase()
    await client.rawQuery('PRAGMA busy_timeout = 0')
    const writer = new BetterSqlite3(file, { timeout: 0 })
    try {
      // Represents a separate process holding the writer transaction through receipt completion.
      writer.exec('BEGIN IMMEDIATE')
      writer
        .prepare(
          `INSERT INTO request_receipts
            (id, scope_id, command_id, operation, request_key, payload_hash, state, created_at, updated_at)
           VALUES (?, 'gotham', 'c1', ?, 'k1', 'hash', 'pending', '2000-01-01', '2000-01-01')`
        )
        .run('live', JSON.stringify(['notes.recover', 'tim-drake']))
      await assert.rejects(
        () => requestDeduplicator.recoverPendingReceipt(client, 'live'),
        /database is locked/
      )
      assert.deepEqual(writer.prepare('SELECT state FROM request_receipts').get(), {
        state: 'pending',
      })
      writer.prepare("UPDATE request_receipts SET state = 'completed', result = 'null'").run()
      writer.exec('COMMIT')
      assert.isFalse(await requestDeduplicator.recoverPendingReceipt(client, 'live'))
      assert.lengthOf(await listReceipts(client), 1)
    } finally {
      writer.close()
    }
  })
})
