import { test } from '@japa/runner'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { requestDeduplicator, type Operation } from '../index.ts'
import { acquireBoundDriverConnection } from '../src/connection_watcher.ts'
import {
  countRows,
  loadMigration,
  makeOperationInput,
  makeSignal,
  readOutcomeCode,
} from './helpers.ts'
import { createPostgresDatabase, postgresEnabled } from './helpers/postgres_database.ts'

const guard = requestDeduplicator
const basicOperation = {
  name: 'postgres-note',
  replayVisibility: 'covered-by-access',
  authorizeAccess: () => {},
  work: async ({ trx, payload }) => {
    await trx.table('notes').insert({ scope_id: 's1', body: payload.body })
    return { body: payload.body }
  },
} satisfies Operation<{ body: string }, undefined, { body: string }>

const code = async (promise: Promise<unknown>) => {
  const [outcome] = await Promise.allSettled([promise])
  return readOutcomeCode(outcome)
}

if (postgresEnabled) {
  test.group('PostgreSQL receipts', () => {
    test('migration checks, pooled execution, replay, conflicts, prune and recovery', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      guard.assertSupportedConnection(client)
      const input = makeOperationInput(1)
      assert.deepEqual(await guard.execute(client, basicOperation, input), {
        replayed: false,
        result: { body: 'note 1' },
      })
      assert.propertyVal(await guard.execute(client, basicOperation, input), 'replayed', true)
      assert.equal(
        await code(guard.execute(client, basicOperation, { ...input, payload: { body: 'other' } })),
        'E_DUPLICATE_REQUEST_CONFLICT'
      )
      assert.equal(
        await code(
          guard.execute(client, basicOperation, {
            ...input,
            requestIdentity: { ...input.requestIdentity, commandId: 'other' },
          })
        ),
        'E_DUPLICATE_REQUEST_CONFLICT'
      )
      assert.equal(await countRows(client, 'notes'), 1)
      const [receipt] = await client.from('request_receipts')
      assert.equal(
        await code(client.from('request_receipts').update({ state: 'unknown' })),
        '23514'
      )
      assert.equal(await code(client.from('request_receipts').update({ result: null })), '23514')
      assert.isFalse(await guard.recoverPendingReceipt(client, receipt.id))
      await client.from('request_receipts').update({ state: 'pending', result: null })
      assert.equal(
        await code(guard.execute(client, basicOperation, input)),
        'E_DUPLICATE_REQUEST_IN_PROGRESS'
      )
      assert.isTrue(await guard.recoverPendingReceipt(client, receipt.id))
      assert.isFalse(await guard.recoverPendingReceipt(client, receipt.id))
      assert.propertyVal(await guard.execute(client, basicOperation, input), 'replayed', false)
      assert.equal(await guard.pruneReceipts(client, { olderThan: new Date('9999-01-01') }), 1)
      const Migration = await loadMigration()
      await new Migration(client, 'receipts', false).execDown()
      assert.equal(await code(guard.execute(client, basicOperation, input)), 'E_RECEIPT_SCHEMA')
    })

    test('prunes completed receipts with a cutoff after year 9999', async ({ assert }) => {
      const { client } = await createPostgresDatabase()
      await guard.execute(client, basicOperation, makeOperationInput(1))
      const olderThan = new Date('+010000-01-01T00:00:00.000Z')
      assert.equal(await guard.pruneReceipts(client, { olderThan }), 1)
      assert.equal(await countRows(client, 'request_receipts'), 0)
    })

    test('rejects ordinary inherited receipt rows before authorizing a replay', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      let accessCalls = 0
      let workCalls = 0
      const guarded: Operation<{ body: string }, undefined, { body: string }> = {
        ...basicOperation,
        authorizeAccess: () => {
          accessCalls++
        },
        work: async ({ trx, payload }) => {
          workCalls++
          await trx.table('notes').insert({ scope_id: 's1', body: payload.body })
          return { body: payload.body }
        },
      }
      const input = makeOperationInput(1)
      assert.propertyVal(await guard.execute(client, guarded, input), 'replayed', false)
      assert.equal(accessCalls, 1)
      assert.equal(workCalls, 1)

      await client.rawQuery(
        'CREATE TABLE request_receipts_inherited () INHERITS (request_receipts)'
      )
      await client.rawQuery(
        `INSERT INTO request_receipts_inherited
         SELECT * FROM ONLY request_receipts WHERE command_id = ?`,
        [input.requestIdentity.commandId]
      )
      await client.rawQuery('DELETE FROM ONLY request_receipts WHERE command_id = ?', [
        input.requestIdentity.commandId,
      ])

      assert.equal(await code(guard.execute(client, guarded, input)), 'E_RECEIPT_SCHEMA')
      assert.equal(accessCalls, 1)
      assert.equal(workCalls, 1)
      assert.equal(await countRows(client, 'notes'), 1)
    })

    for (const change of ['inheritance', 'schema rename'] as const) {
      test(`refuses a receipt table changed during authorization by ${change}`, async ({
        assert,
      }) => {
        const { client, schema } = await createPostgresDatabase()
        const input = makeOperationInput(1)
        const replacement = `${schema}_replacement`
        const displaced = `${schema}_displaced`
        const access = makeSignal()
        const continueAccess = makeSignal()
        let workCalls = 0

        await guard.execute(client, basicOperation, input)
        if (change === 'inheritance') {
          await client.rawQuery(
            'CREATE TABLE detached_receipts (LIKE request_receipts INCLUDING ALL)'
          )
          await client.rawQuery('INSERT INTO detached_receipts SELECT * FROM request_receipts')
          await client.rawQuery('DELETE FROM request_receipts')
        } else {
          await client.rawQuery(`CREATE SCHEMA ${replacement}`)
          await client.rawQuery(
            `CREATE TABLE ${replacement}.request_receipts (LIKE request_receipts)`
          )
        }
        let changed = false
        const pending = client.transaction(async (trx) =>
          guard.executeIn(
            trx,
            {
              ...basicOperation,
              authorizeAccess: async () => {
                access.fire()
                await continueAccess.fired
              },
              work: () => {
                workCalls++
                return { body: 'duplicate' }
              },
            },
            input
          )
        )
        const outcome = code(pending)
        try {
          await Promise.race([access.fired, pending])
          if (change === 'inheritance') {
            await client.rawQuery('ALTER TABLE detached_receipts INHERIT request_receipts')
          } else {
            await client.transaction(async (trx) => {
              await trx.rawQuery(`ALTER SCHEMA ${schema} RENAME TO ${displaced}`)
              await trx.rawQuery(`ALTER SCHEMA ${replacement} RENAME TO ${schema}`)
            })
          }
          changed = true
          continueAccess.fire()
          assert.equal(await outcome, 'E_RECEIPT_SCHEMA')
          assert.equal(workCalls, 0)
          assert.equal(
            await countRows(client, 'request_receipts'),
            change === 'inheritance' ? 1 : 0
          )
          if (change === 'schema rename') {
            assert.equal(await countRows(client, `${displaced}.request_receipts`), 1)
          }
        } finally {
          continueAccess.fire()
          await outcome
          if (change === 'schema rename') {
            if (changed) {
              await client.rawQuery(`DROP SCHEMA ${schema} CASCADE`)
              await client.rawQuery(`ALTER SCHEMA ${displaced} RENAME TO ${schema}`)
            } else {
              await client.rawQuery(`DROP SCHEMA ${replacement} CASCADE`)
            }
          }
        }
        assert.equal(await countRows(client, 'notes'), 1)
      })
    }

    test('uses exact PostgreSQL receipt identifiers and states for maintenance and completion', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      await client.rawQuery(
        "CREATE COLLATION receipt_ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false)"
      )
      await client.rawQuery(`
        ALTER TABLE request_receipts
          ALTER COLUMN id TYPE text COLLATE receipt_ci,
          ALTER COLUMN state TYPE text COLLATE receipt_ci
      `)
      const input = makeOperationInput(1)
      await guard.execute(client, basicOperation, input)
      await client
        .from('request_receipts')
        .update({ id: 'StoredID', state: 'pending', result: null })
      assert.isFalse(await guard.recoverPendingReceipt(client, 'storedid'))
      assert.equal(await countRows(client, 'request_receipts'), 1)
      assert.isTrue(await guard.recoverPendingReceipt(client, 'StoredID'))
      assert.equal(await countRows(client, 'request_receipts'), 0)

      await guard.execute(client, basicOperation, input)
      await client
        .from('request_receipts')
        .update({ id: 'StoredID', state: 'PENDING', result: null })
      assert.isFalse(await guard.recoverPendingReceipt(client, 'StoredID'))
      assert.equal(await countRows(client, 'request_receipts'), 1)
      await client.from('request_receipts').update({ state: 'COMPLETED', result: '{}' })
      assert.equal(await guard.pruneReceipts(client, { olderThan: new Date('9999-01-01') }), 0)
      assert.equal(await countRows(client, 'request_receipts'), 1)
      await client.from('request_receipts').update({ state: 'completed' })
      assert.equal(await guard.pruneReceipts(client, { olderThan: new Date('9999-01-01') }), 1)

      const invalidCompletion = {
        ...basicOperation,
        work: async (context: Parameters<typeof basicOperation.work>[0]) => {
          await context.trx.from('request_receipts').update({ state: 'PENDING' })
          return basicOperation.work(context)
        },
      }
      assert.equal(
        await code(guard.execute(client, invalidCompletion, input)),
        'E_RECEIPT_NOT_PENDING'
      )
      assert.equal(await countRows(client, 'request_receipts'), 0)
      assert.equal(await countRows(client, 'notes'), 2)
    })

    test('reports an incompatible unique equality as a schema error without retrying work', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      await client.rawQuery(
        "CREATE COLLATION receipt_ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false)"
      )
      await client.rawQuery(
        'CREATE UNIQUE INDEX incompatible_identity ON request_receipts (operation, command_id COLLATE receipt_ci)'
      )
      const first = {
        ...makeOperationInput(1),
        requestIdentity: { commandId: 'Alpha', requestKey: 'key-1' },
      }
      const second = { ...first, requestIdentity: { commandId: 'alpha', requestKey: 'key-2' } }
      await guard.execute(client, basicOperation, first)
      assert.equal(await code(guard.execute(client, basicOperation, second)), 'E_RECEIPT_SCHEMA')
      assert.equal(await code(guard.execute(client, basicOperation, second)), 'E_RECEIPT_SCHEMA')
      assert.equal(await countRows(client, 'notes'), 1)
    })

    test('rejects deferrable indexes before access and detects unrelated uniqueness after access', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      let accessCalls = 0
      const operation = {
        ...basicOperation,
        authorizeAccess: () => {
          accessCalls++
        },
      }
      await client.rawQuery(
        'ALTER TABLE request_receipts ADD CONSTRAINT delayed UNIQUE (id) DEFERRABLE'
      )
      assert.equal(
        await code(guard.execute(client, operation, makeOperationInput(1))),
        'E_RECEIPT_SCHEMA'
      )
      assert.equal(accessCalls, 0)
      await client.rawQuery('ALTER TABLE request_receipts DROP CONSTRAINT delayed')
      await client.rawQuery('CREATE UNIQUE INDEX one_per_operation ON request_receipts (operation)')
      await guard.execute(client, operation, makeOperationInput(1))
      assert.equal(
        await code(guard.execute(client, operation, makeOperationInput(2))),
        'E_RECEIPT_SCHEMA'
      )
      assert.equal(accessCalls, 2)
      assert.equal(await countRows(client, 'notes'), 1)
    })

    for (const arbitration of [
      'fresh retry',
      'second winner',
      'partitioned second winner',
    ] as const) {
      const concurrentReservation = arbitration !== 'fresh retry'
      test(`re-arbitrates after prune deletes a conflict (${arbitration})`, async ({ assert }) => {
        const { client } = await createPostgresDatabase()
        if (arbitration === 'partitioned second winner') {
          await client.rawQuery('ALTER TABLE request_receipts RENAME TO original_receipts')
          await client.rawQuery(`
            CREATE TABLE request_receipts (LIKE original_receipts INCLUDING CONSTRAINTS) PARTITION BY LIST(operation);
            CREATE TABLE request_receipts_leaf PARTITION OF request_receipts DEFAULT;
            CREATE UNIQUE INDEX receipt_command ON request_receipts (operation, command_id);
            CREATE UNIQUE INDEX receipt_key ON request_receipts (operation, request_key);
            ALTER TABLE request_receipts_leaf ADD CONSTRAINT delayed UNIQUE (id) DEFERRABLE;
          `)
          let accessCalls = 0
          const blocked = {
            ...basicOperation,
            authorizeAccess: () => {
              accessCalls++
            },
          }
          assert.equal(
            await code(guard.execute(client, blocked, makeOperationInput(1))),
            'E_RECEIPT_SCHEMA'
          )
          assert.equal(accessCalls, 0)
          await client.rawQuery('ALTER TABLE request_receipts_leaf DROP CONSTRAINT delayed')
        }
        const input = makeOperationInput(1)
        await guard.execute(client, basicOperation, input)
        let pruneCalls = 0
        let workCalls = 0
        await client.transaction(async (trx) => {
          const rawQuery = trx.rawQuery.bind(trx)
          trx.rawQuery = ((sql: string, bindings?: []) => {
            if (!sql.startsWith('INSERT INTO')) return rawQuery(sql, bindings)
            return Promise.resolve().then(async () => {
              if (sql.includes('ON CONFLICT')) {
                const result = await rawQuery(sql, bindings)
                assert.lengthOf(result.rows, 0)
                assert.equal(
                  await guard.pruneReceipts(client, { olderThan: new Date('9999-01-01') }),
                  1
                )
                pruneCalls++
                return result
              }
              if (concurrentReservation) {
                assert.propertyVal(
                  await guard.execute(client, basicOperation, input),
                  'replayed',
                  false
                )
              }
              return rawQuery(sql, bindings)
            })
          }) as typeof trx.rawQuery
          const operation = {
            ...basicOperation,
            work: () => {
              workCalls++
              return { body: 'retried' }
            },
          }
          const result = guard.executeIn(trx, operation, input)
          if (concurrentReservation) {
            assert.equal(await code(result), 'E_RECEIPT_RETRY')
            assert.equal(await countRows(trx, 'request_receipts'), 1)
          } else {
            assert.deepEqual(await result, { replayed: false, result: { body: 'retried' } })
          }
        })
        assert.equal(pruneCalls, 1)
        assert.equal(workCalls, concurrentReservation ? 0 : 1)
        assert.equal(await countRows(client, 'request_receipts'), 1)
      })
    }

    test('prune reports a trigger that persistently prevents deleting eligible rows', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      await guard.execute(client, basicOperation, makeOperationInput(1))
      await client.rawQuery(`
        CREATE FUNCTION keep_receipt() RETURNS trigger LANGUAGE plpgsql
          AS $trigger$ BEGIN RETURN NULL; END $trigger$;
        CREATE TRIGGER keep_receipt BEFORE DELETE ON request_receipts
          FOR EACH ROW EXECUTE FUNCTION keep_receipt()
      `)
      assert.equal(
        await code(guard.pruneReceipts(client, { olderThan: new Date('9999-01-01') })),
        'E_RECEIPT_SCHEMA'
      )
      assert.equal(await countRows(client, 'request_receipts'), 1)
    })

    test('competing PostgreSQL pruners do not skip eligible rows across full batches', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      const rows = Array.from({ length: 2205 }, (_, index) => ({
        id: `prune-${index}`,
        scope_id: 'scope',
        command_id: `command-${index}`,
        operation: '["pruner",null]',
        request_key: `request-${index}`,
        payload_hash: 'a'.repeat(64),
        state: 'completed',
        result: '{}',
        created_at: '2000-01-01T00:00:00.000Z',
        updated_at: '2000-01-01T00:00:00.000Z',
      }))
      for (let index = 0; index < rows.length; index += 500) {
        await client.table('request_receipts').insert(rows.slice(index, index + 500))
      }
      const results = await Promise.all([
        guard.pruneReceipts(client, { olderThan: new Date('2001-01-01') }).then(async (deleted) => {
          assert.equal(await countRows(client, 'request_receipts'), 0)
          return deleted
        }),
        guard.pruneReceipts(client, { olderThan: new Date('2001-01-01') }).then(async (deleted) => {
          assert.equal(await countRows(client, 'request_receipts'), 0)
          return deleted
        }),
      ])
      assert.equal(results[0] + results[1], rows.length)
      assert.equal(await countRows(client, 'request_receipts'), 0)
    })

    test('prunes the matching tuple when partition heaps reuse a ctid', async ({ assert }) => {
      const { client } = await createPostgresDatabase()
      await client.rawQuery('DROP TABLE request_receipts')
      await client.rawQuery(`
        CREATE TABLE request_receipts (
          id text NOT NULL,
          scope_id text COLLATE pg_catalog."C" NOT NULL,
          command_id text COLLATE pg_catalog."C" NOT NULL,
          operation text COLLATE pg_catalog."C" NOT NULL,
          request_key text COLLATE pg_catalog."C" NOT NULL,
          payload_hash text NOT NULL,
          state text NOT NULL,
          result text,
          created_at text NOT NULL,
          updated_at text NOT NULL
        ) PARTITION BY LIST(operation)
      `)
      await client.rawQuery(`
        CREATE TABLE request_receipts_eligible PARTITION OF request_receipts
        FOR VALUES IN ('eligible')
      `)
      await client.rawQuery(`
        CREATE TABLE request_receipts_retained PARTITION OF request_receipts
        FOR VALUES IN ('retained')
      `)
      await client.rawQuery(
        'CREATE UNIQUE INDEX request_receipts_operation_command_unique ON request_receipts (operation, command_id)'
      )
      await client.rawQuery(
        'CREATE UNIQUE INDEX request_receipts_operation_request_unique ON request_receipts (operation, request_key)'
      )
      for (const [id, operation, updatedAt] of [
        ['eligible-id', 'eligible', '2000-01-01T00:00:00.000Z'],
        ['retained-id', 'retained', '2020-01-01T00:00:00.000Z'],
      ]) {
        await client.table('request_receipts').insert({
          id,
          scope_id: 'scope',
          command_id: `${id}-command`,
          operation,
          request_key: `${id}-request`,
          payload_hash: 'a'.repeat(64),
          state: 'completed',
          result: '{}',
          created_at: updatedAt,
          updated_at: updatedAt,
        })
      }
      const { rows } = (await client.rawQuery(`
        SELECT (SELECT ctid FROM request_receipts WHERE id = 'eligible-id') =
               (SELECT ctid FROM request_receipts WHERE id = 'retained-id') AS same_ctid
      `)) as { rows: { same_ctid: boolean }[] }
      assert.isTrue(rows[0].same_ctid)
      assert.equal(await guard.pruneReceipts(client, { olderThan: new Date('2001-01-01') }), 1)
      assert.deepEqual(await client.from('request_receipts').select('id'), [{ id: 'retained-id' }])
      await client.rawQuery(`
        INSERT INTO request_receipts
        SELECT id, scope_id, 'ambiguous-command', 'eligible', 'ambiguous-key', payload_hash,
          'pending', NULL, created_at, updated_at FROM request_receipts;
        UPDATE request_receipts SET state = 'pending', result = NULL
      `)
      assert.equal(
        await code(guard.recoverPendingReceipt(client, 'retained-id')),
        'E_RECEIPT_SCHEMA'
      )
      assert.lengthOf(await client.from('request_receipts').where('id', 'retained-id'), 2)
      await client.from('request_receipts').where('operation', 'eligible').delete()
      assert.isTrue(await guard.recoverPendingReceipt(client, 'retained-id'))
      assert.equal(await countRows(client, 'request_receipts'), 0)
    })

    test('stores identities within the package byte limit past a VARCHAR column limit', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      const input = {
        ...makeOperationInput(1),
        actorId: 'al'.repeat(180),
        scopeId: 'sc'.repeat(180),
        requestIdentity: { commandId: 'id'.repeat(180), requestKey: 'key'.repeat(120) },
      }
      assert.propertyVal(await guard.execute(client, basicOperation, input), 'replayed', false)
      assert.propertyVal(await guard.execute(client, basicOperation, input), 'replayed', true)
    })

    test('supports identity limits above PostgreSQL integer range and maintenance on bounded legacy columns', async ({
      assert,
    }) => {
      const { client: wideIdentityClient } = await createPostgresDatabase()
      assert.propertyVal(
        await guard.execute(wideIdentityClient, basicOperation, makeOperationInput(25), {
          maxIdentityBytes: 2_147_483_648,
        }),
        'replayed',
        false
      )

      const { client } = await createPostgresDatabase()
      for (const column of ['scope_id', 'command_id', 'operation', 'request_key']) {
        await client.rawQuery(
          `ALTER TABLE request_receipts ALTER COLUMN ${column} TYPE varchar(255) COLLATE pg_catalog."C"`
        )
      }
      assert.propertyVal(
        await guard.execute(client, basicOperation, makeOperationInput(25), {
          maxIdentityBytes: 255,
        }),
        'replayed',
        false
      )
      await client.table('request_receipts').insert({
        id: 'completed-maintenance',
        scope_id: 'scope',
        command_id: 'pending-command',
        operation: 'pending-operation',
        request_key: 'pending-request',
        payload_hash: 'a'.repeat(64),
        state: 'completed',
        result: '{}',
        created_at: '2000-01-01T00:00:00.000Z',
        updated_at: '2000-01-01T00:00:00.000Z',
      })
      assert.equal(await guard.pruneReceipts(client, { olderThan: new Date('2001-01-01') }), 1)
      await client.table('request_receipts').insert({
        id: 'pending-maintenance',
        scope_id: 'scope',
        command_id: 'pending-command',
        operation: 'pending-operation',
        request_key: 'pending-request',
        payload_hash: 'a'.repeat(64),
        state: 'pending',
        result: null,
        created_at: '2000-01-01T00:00:00.000Z',
        updated_at: '2000-01-01T00:00:00.000Z',
      })
      assert.isTrue(await guard.recoverPendingReceipt(client, 'pending-maintenance'))
    })

    test('ignores a temporary shadow and validates a custom schema with quoted spelling', async ({
      assert,
    }) => {
      const { client, schema } = await createPostgresDatabase()
      await client.transaction(async (trx) => {
        await trx.rawQuery('CREATE TEMP TABLE request_receipts (trap text) ON COMMIT DROP')
        await trx.rawQuery(`ALTER SCHEMA ${schema} RENAME TO "receipts.\\?""quoted"`)
        await trx.rawQuery('SET LOCAL search_path TO pg_temp, "receipts.\\?""quoted"')
        const input = makeOperationInput(1)
        assert.propertyVal(await guard.executeIn(trx, basicOperation, input), 'replayed', false)
        assert.propertyVal(await guard.executeIn(trx, basicOperation, input), 'replayed', true)
        assert.equal(await countRows(trx, 'request_receipts'), 0)
        await trx.rawQuery(`ALTER SCHEMA "receipts.\\?""quoted" RENAME TO ${schema}`)
      })
      assert.equal(await countRows(client, 'request_receipts'), 1)
    })

    test('checks missing columns, partial indexes, rolled-back DDL, and reversed keys', async ({
      assert,
    }) => {
      const { client, schema } = await createPostgresDatabase()
      const input = makeOperationInput(1)
      assert.propertyVal(await guard.execute(client, basicOperation, input), 'replayed', false)
      const trx = await client.transaction()
      try {
        await trx.rawQuery('ALTER TABLE request_receipts RENAME TO displaced_receipts')
        assert.equal(await code(guard.executeIn(trx, basicOperation, input)), 'E_RECEIPT_SCHEMA')
        await trx.rawQuery('ALTER TABLE displaced_receipts RENAME TO request_receipts')
        await trx.rawQuery('ALTER TABLE request_receipts RENAME COLUMN result TO previous_result')
        assert.equal(await code(guard.executeIn(trx, basicOperation, input)), 'E_RECEIPT_SCHEMA')
        // The metadata probe failed in a savepoint, leaving the host transaction usable.
        await trx.rawQuery('ALTER TABLE request_receipts RENAME COLUMN previous_result TO result')
        await trx.rawQuery(
          'ALTER TABLE request_receipts DROP CONSTRAINT request_receipts_operation_command_id_unique'
        )
        await trx.rawQuery(
          "CREATE UNIQUE INDEX partial_command ON request_receipts (operation, command_id) WHERE state = 'completed'"
        )
        assert.equal(await code(guard.executeIn(trx, basicOperation, input)), 'E_RECEIPT_SCHEMA')
        await trx.rawQuery(
          'CREATE UNIQUE INDEX reversed_command ON request_receipts (command_id, operation) INCLUDE (state)'
        )
        assert.propertyVal(await guard.executeIn(trx, basicOperation, input), 'replayed', true)
      } finally {
        await trx.rollback()
      }
      assert.propertyVal(await guard.execute(client, basicOperation, input), 'replayed', true)
      await client.rawQuery(
        'ALTER TABLE request_receipts DROP CONSTRAINT request_receipts_operation_request_key_unique'
      )
      await client.rawQuery(`
        INSERT INTO request_receipts SELECT 'duplicate-id', scope_id, 'duplicate-command',
          operation, request_key, payload_hash, state, result, created_at, updated_at
        FROM request_receipts
      `)
      assert.equal(
        await code(
          client.rawQuery(
            'CREATE UNIQUE INDEX CONCURRENTLY invalid_request ON request_receipts (operation, request_key)'
          )
        ),
        '23505'
      )
      const { rows } = await client.rawQuery(
        'SELECT indisvalid FROM pg_catalog.pg_index WHERE indexrelid = ?::regclass',
        [`${schema}.invalid_request`]
      )
      assert.deepEqual(rows, [{ indisvalid: false }])
      assert.equal(await code(guard.execute(client, basicOperation, input)), 'E_RECEIPT_SCHEMA')
    })

    for (const legacy of [false, true]) {
      test(`uses both identity keys in query plans (legacy collation: ${legacy})`, async ({
        assert,
      }) => {
        const { client } = await createPostgresDatabase()
        if (legacy) {
          for (const column of ['scope_id', 'command_id', 'operation', 'request_key']) {
            await client.rawQuery(
              `ALTER TABLE request_receipts ALTER COLUMN ${column} TYPE text COLLATE pg_catalog."default"`
            )
          }
        }
        const original = {
          ...makeOperationInput(1),
          requestIdentity: { commandId: 'résumé', requestKey: 'key' },
        }
        const distinct = {
          ...makeOperationInput(2),
          requestIdentity: { commandId: 'résumé', requestKey: 'KEY' },
        }
        assert.propertyVal(await guard.execute(client, basicOperation, original), 'replayed', false)
        assert.propertyVal(await guard.execute(client, basicOperation, distinct), 'replayed', false)
        assert.propertyVal(await guard.execute(client, basicOperation, original), 'replayed', true)
        const [receipt] = await client.from('request_receipts')
        await client.rawQuery(
          `
          INSERT INTO request_receipts
          SELECT 'plan-' || sequence, scope_id, 'plan-command-' || sequence, operation,
             'plan-key-' || sequence, payload_hash, state, result, created_at, updated_at
          FROM request_receipts CROSS JOIN generate_series(1, 1500) AS sequence
          WHERE id = ?
        `,
          [receipt.id]
        )
        await client.rawQuery('ANALYZE request_receipts')
        const completion = await client.rawQuery(
          `EXPLAIN UPDATE request_receipts SET state = 'completed' WHERE operation = ? AND command_id = ? AND state::text COLLATE pg_catalog."C" = 'pending'`,
          [receipt.operation, original.requestIdentity.commandId]
        )
        const replay = await client.rawQuery(
          'EXPLAIN SELECT command_id, request_key, payload_hash, state, result FROM request_receipts WHERE operation = ? AND (command_id = ? OR request_key = ?)',
          [
            receipt.operation,
            original.requestIdentity.commandId,
            original.requestIdentity.requestKey,
          ]
        )
        const plan = (result: { rows: { 'QUERY PLAN': string }[] }) =>
          result.rows.map((row) => row['QUERY PLAN']).join('\n')
        assert.match(plan(completion), /Index Cond: .*operation.* AND .*command_id/)
        assert.match(plan(replay), /Index Cond: .*operation.* AND .*command_id/)
        assert.match(plan(replay), /Index Cond: .*operation.* AND .*request_key/)
      })
    }

    test('rejects nondeterministic identity collations and undurable receipt tables before access', async ({
      assert,
    }) => {
      const { client, schema } = await createPostgresDatabase()
      let accessCalls = 0
      const guarded = {
        ...basicOperation,
        authorizeAccess: () => {
          accessCalls++
        },
      }
      await client.rawQuery(
        `CREATE COLLATION ${schema}.receipt_nondeterministic (provider = icu, locale = 'und-u-ks-level1', deterministic = false)`
      )
      await client.rawQuery(
        `ALTER TABLE request_receipts ALTER COLUMN command_id TYPE text COLLATE ${schema}.receipt_nondeterministic USING command_id::text`
      )
      assert.equal(
        await code(guard.execute(client, guarded, makeOperationInput(1))),
        'E_RECEIPT_SCHEMA'
      )
      assert.equal(accessCalls, 0)
      await client.rawQuery(
        'ALTER TABLE request_receipts ALTER COLUMN command_id TYPE text COLLATE pg_catalog."C" USING command_id::text'
      )
      await client.rawQuery('ALTER TABLE request_receipts SET UNLOGGED')
      assert.equal(
        await code(guard.execute(client, guarded, makeOperationInput(2))),
        'E_RECEIPT_SCHEMA'
      )
      assert.equal(accessCalls, 0)
    })

    test('rejects an undersized legacy identity column before access and accepts its documented conversion', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      let accessCalls = 0
      const guarded = {
        ...basicOperation,
        authorizeAccess: () => {
          accessCalls++
        },
      }
      await client.rawQuery(
        'ALTER TABLE request_receipts ALTER COLUMN command_id TYPE varchar(255) COLLATE pg_catalog."C" USING command_id::varchar(255)'
      )
      const longInput = {
        ...makeOperationInput(3),
        actorId: 'al'.repeat(180),
        scopeId: 'sc'.repeat(180),
        requestIdentity: { commandId: 'id'.repeat(180), requestKey: 'key'.repeat(100) },
      }
      assert.equal(await code(guard.execute(client, guarded, longInput)), 'E_RECEIPT_SCHEMA')
      assert.equal(accessCalls, 0)
      await client.rawQuery(
        'ALTER TABLE request_receipts ALTER COLUMN scope_id TYPE varchar(255) COLLATE pg_catalog."C" USING scope_id::varchar(255)'
      )
      assert.equal(await code(guard.execute(client, guarded, longInput)), 'E_RECEIPT_SCHEMA')
      assert.equal(accessCalls, 0)
      await client.rawQuery(
        `ALTER TABLE request_receipts
          ALTER COLUMN scope_id TYPE text COLLATE pg_catalog."C" USING scope_id::text,
          ALTER COLUMN command_id TYPE text COLLATE pg_catalog."C" USING command_id::text,
          ALTER COLUMN operation TYPE text COLLATE pg_catalog."C" USING operation::text,
          ALTER COLUMN request_key TYPE text COLLATE pg_catalog."C" USING request_key::text`
      )
      assert.propertyVal(await guard.execute(client, guarded, longInput), 'replayed', false)
      assert.propertyVal(await guard.execute(client, guarded, longInput), 'replayed', true)
    })

    test('rejects PostgreSQL NUL identities before authorization', async ({ assert }) => {
      const { client } = await createPostgresDatabase()
      let accessCalls = 0
      const guarded = {
        ...basicOperation,
        authorizeAccess: () => {
          accessCalls++
        },
      }
      for (const [field, value] of [
        ['commandId', 'command\0id'],
        ['requestKey', 'request\0key'],
      ] as const) {
        const input = makeOperationInput(4)
        const result = await code(
          guard.execute(client, guarded, {
            ...input,
            requestIdentity: { ...input.requestIdentity, [field]: value },
          })
        )
        assert.equal(result, 'E_INVALID_COMMAND_VALUE')
      }
      assert.equal(
        await code(
          guard.execute(client, guarded, { ...makeOperationInput(5), scopeId: 'bad\0scope' })
        ),
        'E_INVALID_ARGUMENTS_EXCEPTION'
      )
      assert.equal(accessCalls, 0)
    })

    test('recovers from statement errors within an operation and preserves their SQLSTATE', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      const input = makeOperationInput(1)
      await client.transaction(async (trx) => {
        const failed = {
          ...basicOperation,
          work: async (context: Parameters<typeof basicOperation.work>[0]) => {
            await basicOperation.work(context)
            await context.trx.rawQuery('SELECT 1 / 0')
            return { body: 'unreachable' }
          },
        }
        assert.equal(await code(guard.executeIn(trx, failed, input)), '22012')
        assert.equal(await countRows(trx, 'notes'), 0)
        const catches = {
          ...failed,
          work: async (context: Parameters<typeof basicOperation.work>[0]) => {
            assert.equal(await code(failed.work(context)), '22012')
            return { body: 'aborted' }
          },
        }
        const caughtFailure = await guard
          .executeIn(trx, catches, input)
          .catch((error: unknown) => error)
        if (!(caughtFailure instanceof Error) || !('code' in caughtFailure)) {
          throw new Error('Expected the driver to return its 25P02 error')
        }
        assert.equal(caughtFailure.code, '25P02')
        assert.equal('severity' in caughtFailure && caughtFailure.severity, 'ERROR')
        assert.equal(await countRows(trx, 'notes'), 0)
        assert.propertyVal(await guard.executeIn(trx, basicOperation, input), 'replayed', false)
        const failedRelease = {
          ...basicOperation,
          replayVisibility: undefined,
          authorizeReplay: async () => {
            assert.equal(await code(trx.rawQuery('SELECT 1 / 0')), '22012')
          },
        }
        // No receipt UPDATE occurs on replay. The failed transaction is observed at RELEASE.
        const releaseFailure = await guard
          .executeIn(trx, failedRelease, input)
          .catch((error: unknown) => error)
        if (!(releaseFailure instanceof Error) || !('code' in releaseFailure)) {
          throw new Error('Expected the driver to return its 25P02 error')
        }
        assert.equal(releaseFailure.code, '25P02')
        assert.equal('severity' in releaseFailure && releaseFailure.severity, 'ERROR')
        assert.equal(
          await code(
            guard.executeIn(trx, basicOperation, { ...input, payload: { body: 'other' } })
          ),
          'E_DUPLICATE_REQUEST_CONFLICT'
        )
        assert.propertyVal(await guard.executeIn(trx, basicOperation, input), 'replayed', true)
      })
      assert.equal(await countRows(client, 'notes'), 1)
    })

    test('reports native failed owner errors before first bind and with an older driver', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      guard.assertSupportedConnection(client)
      const input = makeOperationInput(1)
      await client.transaction(async (trx) => {
        const connection = await acquireBoundDriverConnection(trx)
        Object.defineProperty(connection, 'getTransactionStatus', {
          configurable: true,
          value: undefined,
        })
        try {
          await trx.rawQuery('SAVEPOINT host_recovery')
          assert.equal(await code(trx.rawQuery('SELECT 1 / 0')), '22012')
          assert.equal(await code(guard.executeIn(trx, basicOperation, input)), '25P02')
          await trx.rawQuery('ROLLBACK TO host_recovery')
          let workCalls = 0
          const operation = {
            ...basicOperation,
            authorizeExecute: async () => {
              assert.equal(await code(trx.rawQuery('SELECT 1 / 0')), '22012')
            },
            work: () => {
              workCalls++
              return { body: 'unexpected' }
            },
          }
          const error = await guard
            .executeIn(trx, operation, input)
            .catch((cause: unknown) => cause)
          assert.propertyVal(error, 'code', '25P02')
          assert.propertyVal(error, 'severity', 'ERROR')
          assert.equal(workCalls, 0)
          assert.propertyVal(await guard.executeIn(trx, basicOperation, input), 'replayed', false)
          assert.propertyVal(await guard.executeIn(trx, basicOperation, input), 'replayed', true)
        } finally {
          Reflect.deleteProperty(connection, 'getTransactionStatus')
        }
      })
    })

    test('does not roll back guard savepoints on a failed successor transaction', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      await client.transaction(async (trx) => {
        const operation = {
          ...basicOperation,
          work: async () => {
            await trx.rawQuery('COMMIT; BEGIN; SAVEPOINT replacement_recovery; SELECT 1 / 0')
            return { body: 'unreachable' }
          },
        }
        const error = await guard
          .executeIn(trx, operation, makeOperationInput(1))
          .catch((cause: unknown) => cause)
        assert.propertyVal(error, 'code', '22012')
        assert.notProperty(error, 'cause')
        assert.equal(await code(trx.rawQuery('SELECT 1')), '25P02')
        await trx.rawQuery('ROLLBACK TO replacement_recovery')
        assert.equal(await countRows(trx, 'notes'), 0)
      })
    })

    test('recognizes quoted savepoint names equal to a rollback keyword', async ({ assert }) => {
      const { client } = await createPostgresDatabase()
      guard.assertSupportedConnection(client)
      await client.transaction(async (trx) => {
        await trx.rawQuery('SAVEPOINT "savepoint"')
        assert.propertyVal(
          await guard.executeIn(trx, basicOperation, makeOperationInput(1)),
          'replayed',
          false
        )
        await trx.rawQuery('ROLLBACK TO "savepoint"')
        assert.propertyVal(
          await guard.executeIn(trx, basicOperation, makeOperationInput(1)),
          'replayed',
          false
        )
        await trx.rawQuery('ROLLBACK WORK TO "savepoint"')
        assert.propertyVal(
          await guard.executeIn(trx, basicOperation, makeOperationInput(1)),
          'replayed',
          false
        )
      })
    })

    test('skips stale operation cleanup after work replaces its host transaction', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      await client.transaction(async (trx) => {
        guard.assertSupportedConnection(trx)
        const replacesOwner = {
          ...basicOperation,
          work: async (context: Parameters<typeof basicOperation.work>[0]) => {
            try {
              await context.trx.rawQuery(
                'COMMIT; BEGIN; SAVEPOINT replacement_recovery; SELECT 1 / 0'
              )
            } catch {
              // The replacement stays usable after its own savepoint is rolled back.
            }
            await context.trx.rawQuery('ROLLBACK TO SAVEPOINT replacement_recovery')
            return { body: 'replacement recovered' }
          },
        }
        assert.equal(
          await code(guard.executeIn(trx, replacesOwner, makeOperationInput(40))),
          'E_TRANSACTION_LOST'
        )
        const { rows } = (await trx.rawQuery('SELECT 1 AS still_open')) as {
          rows: { still_open: number }[]
        }
        assert.equal(rows[0].still_open, 1)
      })
    })

    test('refuses authorization after a routine signature and a host transaction replacement', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      guard.assertSupportedConnection(client)
      await client.rawQuery('CREATE DOMAIN atomic AS integer')
      let accessCalls = 0
      const guarded = {
        ...basicOperation,
        authorizeAccess: () => {
          accessCalls++
        },
      }
      await client.transaction(async (trx) => {
        await trx.rawQuery(`
          CREATE FUNCTION signature_example(begin atomic) RETURNS integer LANGUAGE SQL AS 'SELECT 1';
          SAVEPOINT host_checkpoint;
          COMMIT; BEGIN;
        `)
        assert.equal(
          await code(guard.executeIn(trx, guarded, makeOperationInput(1))),
          'E_TRANSACTION_LOST'
        )
        assert.equal(accessCalls, 0)
        assert.equal(await countRows(trx, 'notes'), 0)
      })
    })

    test('cleans the original owner when rollback-to precedes an error and an unexecuted commit', async ({
      assert,
    }) => {
      const { client, schema } = await createPostgresDatabase()
      await client.transaction(async (trx) => {
        const failed = {
          ...basicOperation,
          work: async (context: Parameters<typeof basicOperation.work>[0]) => {
            await context.trx.rawQuery('SAVEPOINT inner_host')
            await context.trx.rawQuery(`
              CREATE FUNCTION ${schema}.rereview_atomic() RETURNS integer LANGUAGE SQL
                BEGIN ATOMIC SELECT CASE WHEN true THEN 1 ELSE 0 END; END;
              ROLLBACK TO inner_host; SELECT 1 / 0; COMMIT
            `)
            return { body: 'unreachable' }
          },
        }
        const error = await guard
          .executeIn(trx, failed, makeOperationInput(1))
          .catch((cause: unknown) => cause)
        assert.propertyVal(error, 'code', '22012')
        assert.notProperty(error, 'cause')
        assert.equal(await countRows(trx, 'notes'), 0)
        assert.propertyVal(
          await guard.executeIn(trx, basicOperation, makeOperationInput(1)),
          'replayed',
          false
        )
      })
    })

    test('rolls back a failed batch before its later apparent transaction boundary', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      await client.transaction(async (trx) => {
        guard.assertSupportedConnection(trx)
        const failsBeforeCommit = {
          ...basicOperation,
          work: async (context: Parameters<typeof basicOperation.work>[0]) => {
            await context.trx.rawQuery('SELECT 1 / 0; COMMIT')
            return { body: 'unreachable' }
          },
        }
        assert.equal(
          await code(guard.executeIn(trx, failsBeforeCommit, makeOperationInput(43))),
          '22012'
        )
        const { rows } = (await trx.rawQuery('SELECT 1 AS still_open')) as {
          rows: { still_open: number }[]
        }
        assert.equal(rows[0].still_open, 1)
        assert.propertyVal(
          await guard.executeIn(trx, basicOperation, makeOperationInput(44)),
          'replayed',
          false
        )
      })
    })

    test('rolls back after a SQL atomic function body without losing its host transaction', async ({
      assert,
    }) => {
      const { client, schema } = await createPostgresDatabase()
      await client.transaction(async (trx) => {
        guard.assertSupportedConnection(trx)
        const invalidAtomicBody = {
          ...basicOperation,
          work: async (context: Parameters<typeof basicOperation.work>[0]) => {
            await context.trx.rawQuery(
              `CREATE FUNCTION ${schema}.invalid_atomic_body() RETURNS integer LANGUAGE SQL BEGIN ATOMIC SELECT 1; END ATOMIC`
            )
            return { body: 'unreachable' }
          },
        }
        assert.equal(
          await code(guard.executeIn(trx, invalidAtomicBody, makeOperationInput(45))),
          '42601'
        )
        const { rows: afterInvalidBody } = (await trx.rawQuery('SELECT 1 AS still_open')) as {
          rows: { still_open: number }[]
        }
        assert.equal(afterInvalidBody[0].still_open, 1)

        const atomicAndRollback = {
          ...basicOperation,
          work: async (context: Parameters<typeof basicOperation.work>[0]) => {
            await context.trx.rawQuery('SAVEPOINT atomic_body_rollback')
            await context.trx.rawQuery(
              `CREATE FUNCTION ${schema}.atomic_batch_body() RETURNS integer LANGUAGE SQL BEGIN ATOMIC SELECT 1; END; ROLLBACK TO SAVEPOINT atomic_body_rollback`
            )
            return { body: 'atomic batch' }
          },
        }
        assert.propertyVal(
          await guard.executeIn(trx, atomicAndRollback, makeOperationInput(46)),
          'replayed',
          false
        )
        assert.propertyVal(
          await guard.executeIn(trx, atomicAndRollback, makeOperationInput(46)),
          'replayed',
          true
        )

        const rejected = {
          ...basicOperation,
          work: async (context: Parameters<typeof basicOperation.work>[0]) => {
            await context.trx.rawQuery(
              `CREATE FUNCTION ${schema}.atomic_body() RETURNS integer LANGUAGE SQL BEGIN ATOMIC SELECT 1; END`
            )
            throw Object.assign(new Error('operation rejected'), { code: 'E_WORK_FAILURE' })
          },
        }
        assert.equal(
          await code(guard.executeIn(trx, rejected, makeOperationInput(41))),
          'E_WORK_FAILURE'
        )
        const { rows } = (await trx.rawQuery(
          'SELECT pg_catalog.to_regprocedure(?::text) AS function_oid',
          [`${schema}.atomic_body()`]
        )) as { rows: { function_oid: string | null }[] }
        assert.isNull(rows[0].function_oid)
        assert.propertyVal(
          await guard.executeIn(trx, basicOperation, makeOperationInput(42)),
          'replayed',
          false
        )
      })
    })

    test('handles nested operations and refuses replacement transactions after raw COMMIT or ROLLBACK', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      const input = makeOperationInput(1)
      const nested = {
        ...basicOperation,
        work: async (context: Parameters<typeof basicOperation.work>[0]) => {
          await context.trx.transaction((child) =>
            guard.executeIn(child, basicOperation, makeOperationInput(2))
          )
          return basicOperation.work(context)
        },
      }
      assert.propertyVal(await guard.execute(client, nested, input), 'replayed', false)
      assert.equal(await countRows(client, 'notes'), 2)
      for (const [sequence, boundary] of [
        [3, 'COMMIT'],
        [4, 'ROLLBACK'],
      ] as const) {
        const trx = await client.transaction()
        try {
          const endsEarly = {
            ...basicOperation,
            work: async (context: Parameters<typeof basicOperation.work>[0]) => {
              await context.trx.rawQuery(boundary)
              await context.trx.rawQuery('BEGIN')
              return { body: 'ended' }
            },
          }
          assert.equal(
            await code(guard.executeIn(trx, endsEarly, makeOperationInput(sequence))),
            'E_TRANSACTION_LOST'
          )
          assert.equal(
            await code(guard.executeIn(trx, basicOperation, makeOperationInput(5))),
            'E_TRANSACTION_LOST'
          )
          // The operation must not attempt cleanup in the replacement transaction.
          await trx.rawQuery('SELECT 1')
        } finally {
          await trx.rollback()
        }
      }
      assert.equal(await countRows(client, 'notes'), 2)
    })

    test('preserves work errors and skips cleanup when recovery finds a replacement owner', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      const originalError = new Error('work failed after owner change')
      const replaceOwner = {
        ...basicOperation,
        work: async (context: Parameters<typeof basicOperation.work>[0]) => {
          try {
            await context.trx.rawQuery(
              'COMMIT; BEGIN; SAVEPOINT drg_replacement_recovery; SELECT 1 / 0'
            )
          } catch {
            await context.trx.rawQuery('ROLLBACK TO SAVEPOINT drg_replacement_recovery')
          }
          throw originalError
        },
      }

      await client.transaction(async (trx) => {
        guard.assertSupportedConnection(trx)
        const error = await guard
          .executeIn(trx, replaceOwner, makeOperationInput(47))
          .catch((cause: unknown) => cause)
        assert.equal(error, originalError)
        await trx.rawQuery('SELECT 1')
      })
    })

    test('verifies owner identity after rolling back a nested savepoint', async ({ assert }) => {
      const { client } = await createPostgresDatabase()
      const originalError = new Error('work failed after a nested savepoint')
      const failAfterNestedSavepoint = {
        ...basicOperation,
        work: async (context: Parameters<typeof basicOperation.work>[0]) => {
          await context.trx.rawQuery('SAVEPOINT drg_nested_probe')
          throw originalError
        },
      }

      await client.transaction(async (trx) => {
        guard.assertSupportedConnection(trx)
        const originalRawQuery = trx.rawQuery.bind(trx)
        let rolledBack = false
        Object.defineProperty(trx, 'rawQuery', {
          configurable: true,
          value: async (...args: Parameters<typeof trx.rawQuery>) => {
            const [query] = args
            const result = await originalRawQuery(...args)
            if (typeof query === 'string' && query.startsWith('ROLLBACK TO SAVEPOINT drg_')) {
              rolledBack = true
            }
            if (
              rolledBack &&
              typeof query === 'string' &&
              query.includes('pg_catalog.pg_current_xact_id()')
            ) {
              return { rows: [{ transaction_id: '0' }] }
            }
            return result
          },
        })

        const error = await guard
          .executeIn(trx, failAfterNestedSavepoint, makeOperationInput(48))
          .catch((cause: unknown) => cause)
        assert.equal(error, originalError)
        assert.isTrue(rolledBack)
        await originalRawQuery('SELECT 1')
      })
    })

    test('tracks rollback-to batches and transaction replacement observed before the first bind', async ({
      assert,
    }) => {
      const { client } = await createPostgresDatabase()
      let accessCalls = 0
      const guarded = {
        ...basicOperation,
        authorizeAccess: () => {
          accessCalls++
        },
      }
      await client.transaction(async (trx) => {
        guard.assertSupportedConnection(trx)
        await trx.rawQuery('SAVEPOINT host_recovery')
        const first = await guard.executeIn(trx, guarded, makeOperationInput(10))
        assert.isFalse(first.replayed)
        try {
          await trx.rawQuery('SELECT 1 / 0')
        } catch {
          // A failed transaction remains recoverable through the host's earlier savepoint.
        }
        assert.equal(await code(guard.executeIn(trx, guarded, makeOperationInput(10))), '25P02')
        await trx.rawQuery('ROLLBACK TO SAVEPOINT host_recovery')
        const afterRecovery = await guard.executeIn(trx, guarded, makeOperationInput(10))
        assert.isFalse(afterRecovery.replayed)
        await trx.rawQuery('SELECT 1; ROLLBACK WORK TO SAVEPOINT host_recovery;')
        const retry = await guard.executeIn(trx, guarded, makeOperationInput(10))
        assert.isFalse(retry.replayed)
        await trx.rawQuery('SAVEPOINT café')
        const afterUnicodeSavepoint = await guard.executeIn(trx, guarded, makeOperationInput(14))
        assert.isFalse(afterUnicodeSavepoint.replayed)
        await trx.rawQuery('SELECT 1; ROLLBACK WORK TO SAVEPOINT café;')
        const afterUnicodeRollback = await guard.executeIn(trx, guarded, makeOperationInput(14))
        assert.isFalse(afterUnicodeRollback.replayed)
      })

      for (const [sequence, boundary] of [
        [11, 'ROLLBACK; BEGIN;'],
        [12, 'ROLLBACK; BEGIN; SELECT 1 / 0;'],
        [13, "SELECT 'slash\\'; COMMIT; BEGIN;"],
      ] as const) {
        await client.transaction(async (trx) => {
          guard.assertSupportedConnection(trx)
          try {
            await trx.rawQuery(boundary)
          } catch {
            // The partial batch is deliberately caught by its host.
          }
          assert.equal(
            await code(guard.executeIn(trx, guarded, makeOperationInput(sequence))),
            'E_TRANSACTION_LOST'
          )
          await trx.rollback()
        })
      }

      await client.transaction(async (trx) => {
        guard.assertSupportedConnection(trx)
        await trx.rawQuery('SAVEPOINT host_recovery')
        const { rows: originalRows } = (await trx.rawQuery(
          'SELECT pg_catalog.pg_current_xact_id()::text AS transaction_id'
        )) as { rows: { transaction_id: string }[] }
        try {
          await trx.rawQuery('COMMIT; BEGIN; SAVEPOINT host_recovery; SELECT 1 / 0')
        } catch {
          // The boundary batch commits the original owner before the replacement fails.
        }
        await trx.rawQuery('ROLLBACK TO SAVEPOINT host_recovery')
        const { rows: replacementRows } = (await trx.rawQuery(
          'SELECT pg_catalog.pg_current_xact_id()::text AS transaction_id'
        )) as { rows: { transaction_id: string }[] }
        assert.notEqual(replacementRows[0].transaction_id, originalRows[0].transaction_id)
        assert.equal(
          await code(guard.executeIn(trx, guarded, makeOperationInput(14))),
          'E_TRANSACTION_LOST'
        )
      })
      assert.equal(accessCalls, 5)
    })

    test('surfaces a missing operation savepoint as PostgreSQL 3B001', async ({ assert }) => {
      const { client } = await createPostgresDatabase()
      const trx = await client.transaction()
      const rawQuery = trx.rawQuery.bind(trx)
      let savepoint = ''
      trx.rawQuery = ((sql: string, ...args: unknown[]) => {
        if (sql.startsWith('SAVEPOINT drg_')) savepoint = sql.slice('SAVEPOINT '.length)
        return Reflect.apply(rawQuery, trx, [sql, ...args])
      }) as typeof trx.rawQuery
      try {
        const losesSavepoint = {
          ...basicOperation,
          work: async (context: Parameters<typeof basicOperation.work>[0]) => {
            await context.trx.rawQuery(`RELEASE SAVEPOINT ${savepoint}`)
            return basicOperation.work(context)
          },
        }
        const result = await Promise.allSettled([
          guard.executeIn(trx, losesSavepoint, makeOperationInput(1)),
        ])
        assert.equal(readOutcomeCode(result[0]), '3B001')
        assert.isUndefined((result[0] as PromiseRejectedResult).reason.cause)
      } finally {
        await trx.rollback()
      }
      assert.equal(await countRows(client, 'notes'), 0)
    })

    for (const race of [
      'replay',
      'payload',
      'request key',
      'command ID',
      'rolled back winner',
    ] as const) {
      test(`serializes competing connections by ${race}`, async ({ assert }) => {
        const { client } = await createPostgresDatabase()
        const waitInWork = makeSignal()
        const enteredWork = makeSignal()
        const firstOwner = await client.transaction()
        const secondOwner = await client.transaction()
        const backendId = async (trx: TransactionClientContract) => {
          const { rows } = await trx.rawQuery('SELECT pg_backend_pid() AS pid')
          return rows[0].pid as number
        }
        const firstPid = await backendId(firstOwner)
        const secondPid = await backendId(secondOwner)
        assert.notEqual(firstPid, secondPid)
        const input = makeOperationInput(1)
        const competing = {
          ...input,
          payload: race === 'payload' ? { body: 'Private replacement' } : input.payload,
          requestIdentity: {
            commandId: race === 'request key' ? 'other-command' : input.requestIdentity.commandId,
            requestKey: race === 'command ID' ? 'other-request' : input.requestIdentity.requestKey,
          },
        }
        const first = guard.executeIn(
          firstOwner,
          {
            ...basicOperation,
            work: async (context) => {
              enteredWork.fire()
              await waitInWork.fired
              return basicOperation.work(context)
            },
          },
          input
        )
        let second: Promise<PromiseSettledResult<{ replayed: boolean }>[]> | undefined
        try {
          await Promise.race([enteredWork.fired, first])
          second = Promise.allSettled([guard.executeIn(secondOwner, basicOperation, competing)])
          const expires = Date.now() + 3000
          let blocked = false
          while (!blocked && Date.now() < expires) {
            const { rows } = await client.rawQuery(
              'SELECT ? = ANY(pg_blocking_pids(?)) AS blocked',
              [firstPid, secondPid]
            )
            blocked = rows[0].blocked
          }
          assert.isTrue(blocked)
          waitInWork.fire()
          const [, [outcome]] = await Promise.all([
            first.then(async (result) => {
              assert.propertyVal(result, 'replayed', false)
              if (race === 'rolled back winner') await firstOwner.rollback()
              else await firstOwner.commit()
            }),
            second,
          ])
          if (race === 'request key' || race === 'command ID' || race === 'payload') {
            assert.equal(readOutcomeCode(outcome), 'E_DUPLICATE_REQUEST_CONFLICT')
            assert.equal(outcome.status === 'rejected' && outcome.reason.status, 409)
          } else {
            assert.deepEqual(outcome, {
              status: 'fulfilled',
              value: { replayed: race === 'replay', result: { body: 'note 1' } },
            })
          }
          await secondOwner.commit()
          const [notes, receipts] = await Promise.all([
            client.from('notes').select('body'),
            client.from('request_receipts').select('state', 'result'),
          ])
          assert.deepEqual(notes, [{ body: input.payload.body }])
          assert.lengthOf(receipts, 1)
          assert.equal(receipts[0].state, 'completed')
          assert.deepEqual(JSON.parse(receipts[0].result), input.payload)
        } finally {
          waitInWork.fire()
          await Promise.allSettled([first])
          if (!firstOwner.isCompleted) await firstOwner.rollback()
          await second
          if (!secondOwner.isCompleted) await secondOwner.rollback()
        }
      })
    }
  })
}
