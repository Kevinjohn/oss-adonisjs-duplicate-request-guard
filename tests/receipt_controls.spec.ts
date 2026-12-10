import { InvalidArgumentsException } from '@adonisjs/core/exceptions'
import { test } from '@japa/runner'
import { RECEIPTS_TABLE, errors, requestDeduplicator, type Operation } from '../index.ts'
import { completeReceipt } from '../src/receipts.ts'
import {
  countRows,
  createDatabase,
  listReceipts,
  loadMigration,
  makeOperationInput,
} from './helpers.ts'

const COMMAND_INDEX = 'request_receipts_operation_command_id_unique'
const KEY_INDEX = 'request_receipts_operation_request_key_unique'

function makeTrackedOperation() {
  const calls: string[] = []
  const operation: Operation<unknown, undefined, string> = {
    name: 'notes.fixture',
    authorizeAccess() {
      calls.push('access')
    },
    authorizeReplay() {
      calls.push('replay')
    },
    async work({ trx, scopeId }) {
      calls.push('work')
      await trx.table('notes').insert({ scope_id: scopeId, body: 'test note' })
      return 'éé'
    },
  }
  return { calls, operation }
}

test.group('receipt state invariants', () => {
  test('legacy SQLite state collation governs completion and prune while recovery stays exact', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    await client.schema.dropTable(RECEIPTS_TABLE)
    await client.rawQuery(`CREATE TABLE request_receipts (
      id TEXT PRIMARY KEY COLLATE NOCASE,
      scope_id TEXT NOT NULL,
      command_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      request_key TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      state TEXT COLLATE NOCASE NOT NULL,
      result TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`)
    await client.rawQuery(
      `CREATE UNIQUE INDEX ${COMMAND_INDEX} ON request_receipts (operation, command_id)`
    )
    await client.rawQuery(
      `CREATE UNIQUE INDEX ${KEY_INDEX} ON request_receipts (operation, request_key)`
    )

    const { operation } = makeTrackedOperation()
    const uppercasePending: typeof operation = {
      ...operation,
      async work(context, authorization) {
        await context.trx.from(RECEIPTS_TABLE).update({ state: 'PENDING' })
        return operation.work(context, authorization)
      },
    }
    assert.propertyVal(
      await requestDeduplicator.execute(client, uppercasePending, makeOperationInput(1)),
      'replayed',
      false
    )
    await client.from(RECEIPTS_TABLE).update({ id: 'StoredID', state: 'PENDING', result: null })
    assert.isFalse(await requestDeduplicator.recoverPendingReceipt(client, 'StoredID'))
    await client.from(RECEIPTS_TABLE).update({ state: 'pending' })
    assert.isFalse(await requestDeduplicator.recoverPendingReceipt(client, 'storedid'))
    await client.from(RECEIPTS_TABLE).update({ state: 'COMPLETED', result: '{}' })
    assert.equal(
      await requestDeduplicator.pruneReceipts(client, { olderThan: new Date('9999-01-01') }),
      1
    )
    assert.equal(await countRows(client, RECEIPTS_TABLE), 0)
  })

  test('the published migration rejects invalid receipt state and result combinations', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const { operation } = makeTrackedOperation()
    const input = makeOperationInput(1, { actorId: 'barbara-gordon' })
    await requestDeduplicator.execute(client, operation, input)

    for (const invalid of [{ state: 'archived' }, { state: 'pending' }, { result: null }]) {
      const error = await client
        .from(RECEIPTS_TABLE)
        .update(invalid)
        .then(
          () => null,
          (failure) => failure
        )
      assert.equal(error?.code, 'SQLITE_CONSTRAINT_CHECK')
    }
    const [receipt] = await listReceipts(client)
    assert.equal(receipt.state, 'completed')
    assert.equal(receipt.result, '"éé"')

    const Migration = await loadMigration()
    await new Migration(client, 'receipts', false).execDown()
    assert.isFalse(await client.schema.hasTable(RECEIPTS_TABLE))
  })

  test('an invalid state in a legacy table is reported as corruption before replay', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const { operation, calls } = makeTrackedOperation()
    const input = makeOperationInput(1, { actorId: 'barbara-gordon' })
    await requestDeduplicator.execute(client, operation, input)
    // Copy the columns and data without the state checks to model a pre-constraint migration.
    await client.rawQuery('CREATE TABLE legacy_receipts AS SELECT * FROM request_receipts')
    await client.schema.dropTable(RECEIPTS_TABLE)
    await client.schema.renameTable('legacy_receipts', RECEIPTS_TABLE)
    await client.rawQuery(
      'CREATE UNIQUE INDEX legacy_command ON request_receipts (operation, command_id)'
    )
    await client.rawQuery(
      'CREATE UNIQUE INDEX legacy_request ON request_receipts (operation, request_key)'
    )
    await client.from(RECEIPTS_TABLE).update({ state: 'archived' })

    await assert.rejects(
      () => requestDeduplicator.execute(client, operation, input),
      errors.E_RECEIPT_CORRUPT
    )
    assert.deepEqual(calls, ['access', 'work', 'access'])
    assert.equal(await countRows(client, 'notes'), 1)
  })
})

test.group('receipt schema verification', () => {
  for (const [label, createIndex] of [
    ['missing', null],
    ['nonunique', 'CREATE INDEX replacement ON request_receipts (operation, request_key)'],
    [
      'partial',
      "CREATE UNIQUE INDEX replacement ON request_receipts (operation, request_key) WHERE state = 'completed'",
    ],
    [
      'expression',
      'CREATE UNIQUE INDEX replacement ON request_receipts (operation, lower(request_key))',
    ],
    [
      'three columns',
      'CREATE UNIQUE INDEX replacement ON request_receipts (operation, request_key, scope_id)',
    ],
  ] as const) {
    test(`the ${label} request-key index fixture fails before any operation callback`, async ({
      assert,
    }) => {
      const { client } = await createDatabase()
      const { operation, calls } = makeTrackedOperation()
      await client.rawQuery(`DROP INDEX ${KEY_INDEX}`)
      if (createIndex) await client.rawQuery(createIndex)
      await assert.rejects(
        () => requestDeduplicator.execute(client, operation, makeOperationInput(1)),
        errors.E_RECEIPT_SCHEMA
      )
      assert.deepEqual(calls, [])
      assert.lengthOf(await listReceipts(client), 0)
    })
  }

  test('a missing receipts table fails with the schema error', async ({ assert }) => {
    const { client } = await createDatabase()
    const { operation, calls } = makeTrackedOperation()
    await client.schema.dropTable(RECEIPTS_TABLE)
    await assert.rejects(
      () => requestDeduplicator.execute(client, operation, makeOperationInput(1)),
      errors.E_RECEIPT_SCHEMA
    )
    assert.deepEqual(calls, [])
  })

  test('a connection write failure keeps its SQLite error', async ({ assert }) => {
    const { client } = await createDatabase()
    const { operation, calls } = makeTrackedOperation()
    await client.rawQuery('PRAGMA query_only = ON')
    const error = await requestDeduplicator
      .execute(client, operation, makeOperationInput(1))
      .catch((failure) => failure)
    assert.equal(error.code, 'SQLITE_READONLY')
    assert.deepEqual(calls, [])
  })

  test('a managed commit caches index verification and later DDL invalidates it', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const { operation, calls } = makeTrackedOperation()
    const input = makeOperationInput(1)
    await requestDeduplicator.execute(client, operation, input)
    await client.transaction(async (trx) => {
      const rawQuery = trx.rawQuery.bind(trx)
      const queries: string[] = []
      trx.rawQuery = new Proxy(rawQuery, {
        apply(target, receiver, args) {
          queries.push(args[0])
          return Reflect.apply(target, receiver, args)
        },
      })
      const replay = await requestDeduplicator.executeIn(trx, operation, input)
      assert.isTrue(replay.replayed)
      assert.isTrue(queries.some((sql) => sql.includes('schema_version')))
      assert.isFalse(queries.some((sql) => sql.includes('pragma_index_list')))
    })

    await client.rawQuery(`DROP INDEX ${COMMAND_INDEX}`)
    await assert.rejects(
      () => requestDeduplicator.execute(client, operation, makeOperationInput(2)),
      errors.E_RECEIPT_SCHEMA
    )
    assert.deepEqual(calls, ['access', 'work', 'access', 'replay'])
    await client.rawQuery(
      'CREATE UNIQUE INDEX replacement ON request_receipts (command_id, operation)'
    )
    const fresh = await requestDeduplicator.execute(client, operation, makeOperationInput(2))
    assert.isFalse(fresh.replayed)
  })

  for (const [label, operationName, commandId, requestKey] of [
    ['operation names', 'Notes.fixture', 'c1', 'k1'],
    ['command ids', 'notes.fixture', 'C1', 'k2'],
    ['request keys', 'notes.fixture', 'c2', 'K1'],
  ] as const) {
    test(`binary indexes keep case-distinct ${label} separate on NOCASE columns`, async ({
      assert,
    }) => {
      const { client } = await createDatabase()
      await client.schema.dropTable(RECEIPTS_TABLE)
      await client.rawQuery(`CREATE TABLE request_receipts (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        command_id TEXT COLLATE NOCASE NOT NULL,
        operation TEXT COLLATE NOCASE NOT NULL,
        request_key TEXT COLLATE NOCASE NOT NULL,
        payload_hash TEXT NOT NULL,
        state TEXT NOT NULL,
        result TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`)
      await client.rawQuery(`CREATE UNIQUE INDEX ${COMMAND_INDEX}
        ON request_receipts (operation COLLATE BINARY, command_id COLLATE BINARY)`)
      await client.rawQuery(`CREATE UNIQUE INDEX ${KEY_INDEX}
        ON request_receipts (operation COLLATE BINARY, request_key COLLATE BINARY)`)

      const firstInput = { ...makeOperationInput(1), payload: 'first' }
      const secondInput = {
        ...firstInput,
        payload: 'second',
        requestIdentity: { commandId, requestKey },
      }
      const secondOperation: Operation<string, undefined, string> = {
        name: operationName,
        authorizeAccess() {},
        replayVisibility: 'covered-by-access',
        work: ({ payload }) => payload,
      }
      const firstOperation: Operation<string, undefined, string> = {
        name: 'notes.fixture',
        authorizeAccess() {},
        replayVisibility: 'covered-by-access',
        async work({ trx, payload }) {
          // Both receipts are pending when the nested operation completes.
          const second = await requestDeduplicator.executeIn(trx, secondOperation, secondInput)
          assert.deepEqual(second, { replayed: false, result: 'second' })
          return payload
        },
      }
      const first = await requestDeduplicator.execute(client, firstOperation, firstInput)
      assert.deepEqual(first, { replayed: false, result: 'first' })
      const secondReplay = await requestDeduplicator.execute(client, secondOperation, secondInput)
      assert.deepEqual(secondReplay, { replayed: true, result: 'second' })
      const firstReplay = await requestDeduplicator.execute(client, firstOperation, firstInput)
      assert.deepEqual(firstReplay, { replayed: true, result: 'first' })
      const receipts = await listReceipts(client)
      assert.deepEqual(
        receipts.map(({ state }) => state),
        ['completed', 'completed']
      )
    })
  }

  test('a host savepoint can reuse an uncommitted schema cookie for different indexes', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const { operation, calls } = makeTrackedOperation()
    const input = makeOperationInput(1, { actorId: 'barbara-gordon' })
    await requestDeduplicator.execute(client, operation, input)

    await client.transaction(async (trx) => {
      await trx.rawQuery('SAVEPOINT host_schema')
      await trx.rawQuery('CREATE TABLE host_fixture (id integer)')
      const verifiedCookie = await trx.rawQuery('PRAGMA main.schema_version')
      const replay = await requestDeduplicator.executeIn(trx, operation, input)
      assert.isTrue(replay.replayed)
      await trx.rawQuery('ROLLBACK TO SAVEPOINT host_schema')
      await trx.rawQuery(`DROP INDEX ${COMMAND_INDEX}`)
      assert.deepEqual(await trx.rawQuery('PRAGMA main.schema_version'), verifiedCookie)
      await assert.rejects(
        () => requestDeduplicator.executeIn(trx, operation, input),
        errors.E_RECEIPT_SCHEMA
      )
      await trx.rawQuery('ROLLBACK TO SAVEPOINT host_schema')
      await trx.rawQuery('RELEASE SAVEPOINT host_schema')
    })
    assert.deepEqual(calls, ['access', 'work', 'access', 'replay'])
  })

  test('a failed managed owner leaves index verification cold for the next operation', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const { operation } = makeTrackedOperation()
    const input = makeOperationInput(1, { actorId: 'barbara-gordon' })
    const failure = new Error('managed work failed')
    await assert.rejects(
      () =>
        requestDeduplicator.execute(
          client,
          {
            ...operation,
            work() {
              throw failure
            },
          },
          input
        ),
      failure.message
    )

    await client.transaction(async (trx) => {
      const rawQuery = trx.rawQuery.bind(trx)
      const queries: string[] = []
      trx.rawQuery = new Proxy(rawQuery, {
        apply(target, receiver, args) {
          queries.push(args[0])
          return Reflect.apply(target, receiver, args)
        },
      })
      const outcome = await requestDeduplicator.executeIn(trx, operation, input)
      assert.isFalse(outcome.replayed)
      assert.isTrue(queries.some((sql) => sql.includes('pragma_index_list')))
    })
  })

  test('a rolled-back schema version is never reused as a cached verdict', async ({ assert }) => {
    const { client } = await createDatabase()
    const { operation, calls } = makeTrackedOperation()
    const input = makeOperationInput(1)
    const rollback = new Error('test rollback')
    await assert.rejects(
      () =>
        client.transaction(async (trx) => {
          await trx.rawQuery('CREATE TABLE temporary_fixture (id integer)')
          await requestDeduplicator.executeIn(trx, operation, input)
          throw rollback
        }),
      /test rollback/
    )
    // This committed change reuses the schema version of CREATE TABLE inside the rollback.
    await client.rawQuery(`DROP INDEX ${COMMAND_INDEX}`)
    await assert.rejects(
      () => requestDeduplicator.execute(client, operation, input),
      errors.E_RECEIPT_SCHEMA
    )
    assert.deepEqual(calls, ['access', 'work'])
    assert.lengthOf(await listReceipts(client), 0)
  })
})

test.group('canonical payload snapshot', () => {
  test('a receipt created with the published hash format still replays', async ({ assert }) => {
    const { client } = await createDatabase()
    const { operation, calls } = makeTrackedOperation()
    const input = makeOperationInput(1)
    const writtenAt = '2026-11-30T00:00:00.000Z'
    await client.table(RECEIPTS_TABLE).insert({
      id: 'existing-fixture',
      scope_id: input.scopeId,
      command_id: input.requestIdentity.commandId,
      operation: JSON.stringify([operation.name, input.actorId]),
      request_key: input.requestIdentity.requestKey,
      payload_hash: '7351831212be878285997b8a96824b59ddca701d68c9f32ee920b2abf72dc1d1',
      state: 'completed',
      result: '"existing result"',
      created_at: writtenAt,
      updated_at: writtenAt,
    })
    const outcome = await requestDeduplicator.execute(client, operation, input)
    assert.deepEqual(outcome, { replayed: true, result: 'existing result' })
    assert.deepEqual(calls, ['access', 'replay'])
    assert.equal(await countRows(client, 'notes'), 0)
  })

  for (const owner of ['managed', 'host'] as const) {
    test(`${owner} callbacks share the frozen dispatch-time JSON`, async ({ assert }) => {
      const { client } = await createDatabase()
      const originalPayload = { body: { text: 'first' }, list: [1, 2] }
      const ready = Promise.withResolvers<void>()
      const proceed = Promise.withResolvers<void>()
      const accessPayloads: (typeof originalPayload)[] = []
      const operation: Operation<typeof originalPayload, undefined, string> = {
        name: 'notes.snapshot',
        async authorizeAccess({ payload }) {
          accessPayloads.push(payload)
          ready.resolve()
          await proceed.promise
        },
        authorizeExecute({ payload }) {
          assert.strictEqual(payload, accessPayloads[0])
          assert.isFalse(Reflect.set(payload.body, 'text', 'changed by callback'))
          assert.isFalse(Reflect.set(payload.list, '0', 3))
        },
        work({ payload }) {
          assert.strictEqual(payload, accessPayloads[0])
          return payload.body.text
        },
        authorizeReplay({ payload }) {
          assert.strictEqual(payload, accessPayloads[1])
          assert.isTrue(Object.isFrozen(payload))
        },
      }
      const input = { ...makeOperationInput(1), payload: originalPayload }
      const execute = () =>
        owner === 'managed'
          ? requestDeduplicator.execute(client, operation, input)
          : client.transaction((trx) => requestDeduplicator.executeIn(trx, operation, input))
      const pending = execute()
      await Promise.race([ready.promise, pending])
      originalPayload.body.text = 'changed by caller'
      originalPayload.list.push(3)
      proceed.resolve()
      assert.deepEqual(await pending, { replayed: false, result: 'first' })
      assert.notStrictEqual(accessPayloads[0], originalPayload)

      input.payload = { body: { text: 'first' }, list: [1, 2] }
      assert.deepEqual(await execute(), { replayed: true, result: 'first' })
    })
  }
})

test.group('receipt limits', () => {
  test('the limits count UTF-8 bytes and refuse oversized input before the writer query', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const { operation, calls } = makeTrackedOperation()
    const input = {
      ...makeOperationInput(1),
      requestIdentity: { commandId: 'é'.repeat(14), requestKey: 'key' },
      payload: 'éé',
    }
    await client.transaction(async (trx) => {
      const rawQuery = trx.rawQuery.bind(trx)
      const queries: string[] = []
      trx.rawQuery = new Proxy(rawQuery, {
        apply(target, receiver, args) {
          queries.push(args[0])
          return Reflect.apply(target, receiver, args)
        },
      })
      await assert.rejects(
        () => requestDeduplicator.executeIn(trx, operation, input, { maxIdentityBytes: 27 }),
        errors.E_INVALID_COMMAND_VALUE
      )
      await assert.rejects(
        () => requestDeduplicator.executeIn(trx, operation, input, { maxPayloadBytes: 5 }),
        errors.E_INVALID_COMMAND_VALUE
      )
      await assert.rejects(
        () =>
          requestDeduplicator.executeIn(
            trx,
            operation,
            { ...input, payload: { a: 1, b: 2 } },
            {
              maxPayloadBytes: 1,
            }
          ),
        errors.E_INVALID_COMMAND_VALUE
      )
      assert.deepEqual(queries, [])
      const outcome = await requestDeduplicator.executeIn(trx, operation, input, {
        maxIdentityBytes: 28,
        maxPayloadBytes: 6,
        maxResultBytes: 6,
      })
      assert.deepEqual(outcome, { replayed: false, result: 'éé' })
    })
    assert.deepEqual(calls, ['access', 'work'])
  })

  test('default limits refuse oversized input and explicit host limits override them', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const { operation, calls } = makeTrackedOperation()
    const input = makeOperationInput(1)
    const oversizedIdentity = { commandId: 'a'.repeat(1025), requestKey: 'key' }
    const oversizedPayload = 'a'.repeat(65_535)
    await assert.rejects(
      () =>
        requestDeduplicator.execute(client, operation, {
          ...input,
          requestIdentity: oversizedIdentity,
        }),
      errors.E_INVALID_COMMAND_VALUE
    )
    await assert.rejects(
      () => requestDeduplicator.execute(client, operation, { ...input, payload: oversizedPayload }),
      errors.E_INVALID_COMMAND_VALUE
    )
    await assert.rejects(
      () => requestDeduplicator.execute(client, operation, input, { maxPayloadBytes: 0 }),
      InvalidArgumentsException
    )
    assert.deepEqual(calls, [])
    const outcome = await requestDeduplicator.execute(
      client,
      operation,
      { ...input, requestIdentity: oversizedIdentity, payload: oversizedPayload },
      { maxIdentityBytes: 1025, maxPayloadBytes: 65_537, maxResultBytes: undefined }
    )
    assert.isFalse(outcome.replayed)
  })

  test('a host identity field outside the limit is the host error, not the client 400', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const { operation, calls } = makeTrackedOperation()
    const input = makeOperationInput(1)
    const cases = [
      {
        field: 'operation name',
        operation: { ...operation, name: 'n'.repeat(1025) },
        input,
        limits: {},
      },
      { field: 'actorId', operation, input: { ...input, actorId: 123 as never }, limits: {} },
      { field: 'scopeId', operation, input: { ...input, scopeId: 's'.repeat(1025) }, limits: {} },
      // Each field fits in 20 bytes; the encoded ["notes.fixture","aaaaaaaaaa"] tuple does not.
      {
        field: 'operation/actor tuple',
        operation,
        input: { ...input, actorId: 'a'.repeat(10) },
        limits: { maxIdentityBytes: 20 },
      },
    ]
    for (const host of cases) {
      const error = await requestDeduplicator
        .execute(client, host.operation, host.input, host.limits)
        .catch((failure) => failure)
      assert.instanceOf(error, InvalidArgumentsException, host.field)
      assert.notInstanceOf(error, errors.E_INVALID_COMMAND_VALUE, host.field)
      assert.equal(error.status, 500, host.field)
      assert.include(error.message, `${host.field} must be text within limits.maxIdentityBytes`)
    }
    assert.deepEqual(calls, [])

    const clientError = await requestDeduplicator
      .execute(client, operation, {
        ...input,
        requestIdentity: { commandId: 'c'.repeat(1025), requestKey: 'k1' },
      })
      .catch((failure) => failure)
    assert.instanceOf(clientError, errors.E_INVALID_COMMAND_VALUE)
    assert.equal(clientError.status, 400)
    assert.deepEqual(calls, [])
    assert.lengthOf(await listReceipts(client), 0)
  })

  test('an oversized work result rolls back with its receipt even when the host commits', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const { operation, calls } = makeTrackedOperation()
    const input = makeOperationInput(1)
    await client.transaction(async (trx) => {
      await assert.rejects(
        () => requestDeduplicator.executeIn(trx, operation, input, { maxResultBytes: 5 }),
        errors.E_INVALID_COMMAND_RESULT
      )
      await trx.table('notes').insert({ scope_id: 's1', body: 'independent host write' })
    })
    assert.lengthOf(await listReceipts(client), 0)
    const notes = await client.from('notes')
    assert.deepEqual(
      notes.map(({ body }) => body),
      ['independent host write']
    )
    const retry = await requestDeduplicator.execute(client, operation, input)
    assert.isFalse(retry.replayed)
    assert.deepEqual(calls, ['access', 'work', 'access', 'work'])
  })

  test('an existing result over the current limit is refused before replay authorisation', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const { operation, calls } = makeTrackedOperation()
    const input = makeOperationInput(1)
    await requestDeduplicator.execute(client, operation, input)
    for (const maxResultBytes of [2, 5]) {
      await assert.rejects(
        () => requestDeduplicator.execute(client, operation, input, { maxResultBytes }),
        errors.E_INVALID_COMMAND_RESULT
      )
    }
    assert.deepEqual(calls, ['access', 'work', 'access', 'access'])
    assert.deepEqual(await requestDeduplicator.execute(client, operation, input), {
      replayed: true,
      result: 'éé',
    })
    assert.equal(await countRows(client, 'notes'), 1)
  })

  test('an unreadable stored result returns the typed error with a fixed message', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const { operation, calls } = makeTrackedOperation()
    const input = makeOperationInput(1)
    await requestDeduplicator.execute(client, operation, input)
    await client.from(RECEIPTS_TABLE).update({ result: 'fixture-only stored value' })
    const failure = await requestDeduplicator
      .execute(client, operation, input)
      .catch((error) => error)
    assert.instanceOf(failure, errors.E_INVALID_COMMAND_RESULT)
    assert.equal(failure.message, errors.E_INVALID_COMMAND_RESULT.message)
    assert.deepEqual(calls, ['access', 'work', 'access'])
  })
})

test('receipt completion failure exposes a fixed message without the command identity', async ({
  assert,
}) => {
  const { client } = await createDatabase()
  const error = await client
    .transaction((trx) =>
      completeReceipt(trx, {
        namespace: JSON.stringify(['notes.fixture', 'alice']),
        commandId: 'fixture-only identifier',
        serialized: 'null',
      })
    )
    .catch((failure) => failure)
  assert.instanceOf(error, errors.E_RECEIPT_NOT_PENDING)
  assert.equal(error.status, 500)
  assert.equal(error.message, 'Command could not be completed')
  assert.notInclude(JSON.stringify(error), 'fixture-only identifier')
})
