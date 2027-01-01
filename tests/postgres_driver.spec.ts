import { getActiveTest, test } from '@japa/runner'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { requestDeduplicator as guard } from '../index.ts'
import { makeOperationInput, readOutcomeCode } from './helpers.ts'
import { makePostgresDatabase } from './helpers/postgres_database.ts'

type Statement = { text: string; values: unknown[] }
type Result = { command: string; rows: object[]; rowCount?: number }
type Respond = (statement: Statement) => Result | Result[]
type DriverState = { transactionId: string; status: 'I' | 'T' | 'E' }

/** Replaces only the pg socket boundary. Lucid, Knex SQL compilation and pool events are real. */
function stubPostgres(
  respond: Respond,
  exposeTransactionStatus = true,
  driverState: DriverState = { transactionId: 'driver-xid-1', status: 'T' }
) {
  const db = makePostgresDatabase()
  getActiveTest()!.cleanup(() => db.manager.closeAll())
  const client = db.connection()
  const knex = client.getWriteClient().client
  knex.acquireRawConnection = async () => ({
    ...(exposeTransactionStatus ? { getTransactionStatus: () => driverState.status } : {}),
    query(statement: Statement, callback: (error: unknown, result?: Result | Result[]) => void) {
      void Promise.resolve().then(() => {
        try {
          callback(
            null,
            statement.text.startsWith('SELECT pg_catalog.pg_current_xact_id()')
              ? result('SELECT', [{ transaction_id: driverState.transactionId }])
              : respond(statement)
          )
        } catch (error) {
          callback(error)
        }
      })
    },
  })
  knex.destroyRawConnection = async () => {}
  return client
}

const result = (command: string, rows: object[] = [], rowCount = rows.length) => ({
  command,
  rows,
  rowCount,
})
const operation = {
  name: 'driver-contract',
  replayVisibility: 'covered-by-access' as const,
  authorizeAccess: () => {},
  work: () => ({ saved: true }),
}
const input = makeOperationInput(1)

function controlStatement({ text }: Statement) {
  const [command] = text.trim().split(/[;\s]/)
  if (['BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'LOCK'].includes(command)) {
    return result(command)
  }
  throw new Error(`Unexpected SQL: ${text}`)
}

function schemaStatement({ text }: Statement, schema = 'receipts') {
  if (text.includes('current_schemas(false)'))
    return result('SELECT', [{ schema_name: schema, relation_id: '42' }])
  if (text.includes('pg_catalog.pg_inherits'))
    return result('SELECT', [{ found: true, incompatible: false }])
  if (text.includes('pg_catalog.pg_index')) {
    return result('SELECT', [{ identity_column: 'command_id' }, { identity_column: 'request_key' }])
  }
  if (text.includes(' LIMIT 0')) return result('SELECT')
}

test.group('PostgreSQL driver contract without a server', () => {
  test('prunes through the PostgreSQL locked batch query', async ({ assert }) => {
    let batches = 0
    const client = stubPostgres((statement) => {
      if (statement.text.startsWith('WITH batch AS')) {
        batches++
        assert.include(statement.text, 'receipts.tableoid = batch.tableoid')
        assert.include(statement.text, 'receipts.ctid = batch.ctid')
        return result('DELETE')
      }
      if (statement.text.startsWith('select')) return result('SELECT')
      return schemaStatement(statement) ?? controlStatement(statement)
    })

    assert.equal(await guard.pruneReceipts(client, { olderThan: new Date() }), 0)
    assert.equal(batches, 1)
  })

  test('stops stalled PostgreSQL pruning and rolls back an ambiguous recovery', async ({
    assert,
  }) => {
    let pruneBatches = 0
    let rolledBack = false
    const client = stubPostgres((statement) => {
      if (statement.text.startsWith('WITH batch AS')) {
        pruneBatches++
        return result('DELETE')
      }
      if (statement.text.startsWith('select')) return result('SELECT', [{ id: 'retained' }])
      if (statement.text.startsWith('delete')) return result('DELETE', [], 2)
      if (statement.text === 'ROLLBACK') rolledBack = true
      return schemaStatement(statement) ?? controlStatement(statement)
    })
    const [pruned] = await Promise.allSettled([
      guard.pruneReceipts(client, { olderThan: new Date() }),
    ])
    assert.equal(readOutcomeCode(pruned), 'E_RECEIPT_SCHEMA')
    assert.equal(pruneBatches, 2)
    const [recovered] = await Promise.allSettled([guard.recoverPendingReceipt(client, 'ambiguous')])
    assert.equal(readOutcomeCode(recovered), 'E_RECEIPT_SCHEMA')
    assert.isTrue(rolledBack)
  })

  for (const [retry, expected] of [
    ['success', 'fulfilled'],
    ['suppressed', 'E_RECEIPT_SCHEMA'],
    ['non-unique error', '42501'],
    ['unrelated index', 'E_RECEIPT_SCHEMA'],
    ['missing index metadata', 'E_RECEIPT_SCHEMA'],
    ['identity index', 'E_RECEIPT_RETRY'],
  ] as const) {
    test(`re-arbitrates a stale PostgreSQL insert conflict (${retry})`, async ({ assert }) => {
      let insertions = 0
      let workCalls = 0
      const client = stubPostgres((statement) => {
        if (statement.text.includes('AS identity_conflict')) {
          return result('SELECT', [{ identity_conflict: retry === 'identity index' }])
        }
        if (statement.text.startsWith('INSERT INTO')) {
          insertions++
          if (insertions === 1 || retry === 'suppressed') return result('INSERT')
          if (retry === 'success') return result('INSERT', [{ id: 'new-receipt' }])
          throw Object.assign(new Error('retry failed'), {
            code: retry === 'non-unique error' ? '42501' : '23505',
            ...(retry === 'missing index metadata'
              ? {}
              : {
                  schema: 'receipts',
                  table: 'request_receipts',
                  constraint: 'conflicting_index',
                }),
          })
        }
        if (statement.text.startsWith('select')) return result('SELECT')
        if (statement.text.startsWith('update')) return result('UPDATE', [], 1)
        return schemaStatement(statement) ?? controlStatement(statement)
      })
      const guarded = {
        ...operation,
        work: () => {
          workCalls++
          return { saved: true }
        },
      }
      const [outcome] = await Promise.allSettled([guard.execute(client, guarded, input)])
      assert.equal(readOutcomeCode(outcome), expected)
      assert.equal(insertions, 2)
      assert.equal(workCalls, retry === 'success' ? 1 : 0)
    })
  }

  test('rejects storage-bearing relations with an incompatible persistence before access', async ({
    assert,
  }) => {
    let accessCalls = 0
    const client = stubPostgres((statement) => {
      if (statement.text.includes('pg_catalog.pg_inherits'))
        return result('SELECT', [{ found: true, incompatible: true }])
      return schemaStatement(statement) ?? controlStatement(statement)
    })
    const guarded = {
      ...operation,
      authorizeAccess: () => {
        accessCalls++
      },
    }

    const [outcome] = await Promise.allSettled([guard.execute(client, guarded, input)])
    assert.equal(readOutcomeCode(outcome), 'E_RECEIPT_SCHEMA')
    assert.equal(accessCalls, 0)
  })

  test('uses the pg result shape and qualified tables through normal package entry points', async ({
    assert,
  }) => {
    let receipt:
      | {
          command_id: unknown
          request_key: unknown
          payload_hash: unknown
          state: string
          result: unknown
        }
      | undefined
    const client = stubPostgres((statement) => {
      const { text, values } = statement
      const schema = schemaStatement(statement, 'driver.?schema')
      if (schema) return schema
      if (text.startsWith('INSERT INTO')) {
        assert.include(text, String.raw`U&"driver.\003fschema"."request_receipts"`)
        if (receipt) return result('INSERT')
        receipt = {
          command_id: values[2],
          request_key: values[4],
          payload_hash: values[5],
          state: 'pending',
          result: null,
        }
        return result('INSERT', [{ id: values[0] }])
      }
      if (text.startsWith('update')) {
        assert.include(text, 'U&"driver.')
        assert.include(text, 'operation = $')
        receipt!.state = 'completed'
        receipt!.result = values[1]
        return result('UPDATE', [], 1)
      }
      if (text.startsWith('select')) {
        if (text.includes("octet_length(pg_catalog.convert_to(result, 'UTF8'))")) {
          assert.include(text, "octet_length(pg_catalog.convert_to(result, 'UTF8'))")
          return result('SELECT', receipt ? [receipt] : [])
        }
        return result('SELECT')
      }
      if (text.startsWith('delete')) {
        assert.include(text, 'U&"driver.')
        return result('DELETE', [], 1)
      }
      if (text.startsWith('WITH batch AS')) {
        const deleted = receipt
        receipt = undefined
        return result('DELETE', deleted ? [{ id: 'receipt-id' }] : [])
      }
      return controlStatement(statement)
    })
    assert.deepEqual(await guard.execute(client, operation, input), {
      replayed: false,
      result: { saved: true },
    })
    assert.deepEqual(await guard.execute(client, operation, input), {
      replayed: true,
      result: { saved: true },
    })
    assert.equal(await guard.pruneReceipts(client, { olderThan: new Date() }), 1)
    assert.isTrue(await guard.recoverPendingReceipt(client, 'receipt-id'))
  })

  test('supports execute and nested executeIn without a driver transaction-status getter', async ({
    assert,
  }) => {
    const client = stubPostgres((statement) => {
      const { text } = statement
      return (
        schemaStatement(statement) ??
        (text.startsWith('INSERT INTO')
          ? result('INSERT', [{ id: 'receipt-id' }])
          : text.startsWith('update')
            ? result('UPDATE', [], 1)
            : text.startsWith('select')
              ? result('SELECT')
              : controlStatement(statement))
      )
    }, false)
    const nested = {
      ...operation,
      work: async (context: { trx: TransactionClientContract }) => {
        await context.trx.transaction((child) =>
          guard.executeIn(child, operation, makeOperationInput(2))
        )
        return { saved: true }
      },
    }
    const resultIn = await client.transaction(async (trx) => {
      guard.assertSupportedConnection(trx)
      return guard.executeIn(trx, nested, makeOperationInput(1))
    })
    assert.propertyVal(resultIn, 'replayed', false)
    assert.propertyVal(
      await guard.execute(client, operation, makeOperationInput(3)),
      'replayed',
      false
    )
  })

  test('distinguishes schema errors from operational errors and missing savepoints', async ({
    assert,
  }) => {
    for (const [failure, expected] of [
      ['missing table', 'E_RECEIPT_SCHEMA'],
      ['missing index', 'E_RECEIPT_SCHEMA'],
      ['42P01', 'E_RECEIPT_SCHEMA'],
      ['42703', 'E_RECEIPT_SCHEMA'],
      ['42501', '42501'],
      ['3B001', '3B001'],
    ]) {
      const client = stubPostgres((statement) => {
        const { text } = statement
        if (failure === 'missing table' && text.includes('current_schemas(false)'))
          return result('SELECT')
        if (failure === 'missing index' && text.includes('AS identity_column'))
          return result('SELECT')
        const failureStatement = failure === '3B001' ? 'RELEASE SAVEPOINT' : 'LOCK TABLE'
        if (!failure.startsWith('missing') && text.startsWith(failureStatement))
          throw Object.assign(new Error(failure), { code: failure })
        if (text.startsWith('INSERT INTO')) return result('INSERT', [{ id: 'receipt-id' }])
        if (text.startsWith('update')) return result('UPDATE', [], 1)
        return schemaStatement(statement) ?? controlStatement(statement)
      })
      const [outcome] = await Promise.allSettled([guard.execute(client, operation, input)])
      assert.equal(readOutcomeCode(outcome), expected)
    }
  })

  test('rejects PostgreSQL NUL identities before authorization', async ({ assert }) => {
    let accessCalls = 0
    const client = stubPostgres(controlStatement)
    const guarded = {
      ...operation,
      authorizeAccess: () => {
        accessCalls++
      },
    }
    for (const [field, value] of [
      ['commandId', 'command\0id'],
      ['requestKey', 'request\0key'],
    ] as const) {
      const request = makeOperationInput(2)
      const outcome = await Promise.allSettled([
        guard.execute(client, guarded, {
          ...request,
          requestIdentity: { ...request.requestIdentity, [field]: value },
        }),
      ])
      assert.equal(readOutcomeCode(outcome[0]), 'E_INVALID_COMMAND_VALUE')
      assert.equal(
        outcome[0].status === 'rejected' && outcome[0].reason.message,
        'Command identity fields cannot contain U+0000'
      )
    }
    const scope = await Promise.allSettled([
      guard.execute(client, guarded, { ...makeOperationInput(3), scopeId: 'bad\0scope' }),
    ])
    assert.equal(readOutcomeCode(scope[0]), 'E_INVALID_ARGUMENTS_EXCEPTION')
    assert.equal(accessCalls, 0)
  })

  test('tracks each lease through driver error, rollback-to-savepoint and raw transaction ends', async ({
    assert,
  }) => {
    const client = stubPostgres((statement) => {
      if (statement.text === 'SELECT lost')
        throw Object.assign(new Error('lost'), { code: '25P01' })
      if (statement.text === 'SELECT aborted')
        throw Object.assign(new Error('aborted'), { code: '25P02' })
      if (statement.text === 'SELECT 1; COMMIT') return [result('SELECT'), result('COMMIT')]
      if (statement.text.startsWith('INSERT INTO')) return result('INSERT', [{ id: 'receipt-id' }])
      if (statement.text.startsWith('update')) return result('UPDATE', [], 1)
      return schemaStatement(statement) ?? controlStatement(statement)
    })

    for (const [sql, expected, next] of [
      ['SELECT aborted', '25P02', 'fulfilled'],
      ['SELECT lost', '25P01', 'E_TRANSACTION_LOST'],
      ['SELECT 1; COMMIT', 'E_TRANSACTION_LOST', 'E_TRANSACTION_LOST'],
      ['ROLLBACK', 'E_TRANSACTION_LOST', 'E_TRANSACTION_LOST'],
    ]) {
      const trx = await client.transaction()
      try {
        const [outcome] = await Promise.allSettled([
          guard.executeIn(
            trx,
            {
              ...operation,
              work: async () => {
                await trx.rawQuery(sql)
                return { saved: true }
              },
            },
            input
          ),
        ])
        assert.equal(readOutcomeCode(outcome), expected)
        const [retry] = await Promise.allSettled([guard.executeIn(trx, operation, input)])
        assert.equal(readOutcomeCode(retry), next)
      } finally {
        await trx.rollback()
      }
    }
  })

  test('refuses stale cleanup after rollback-to recovers a replacement owner', async ({
    assert,
  }) => {
    const state: DriverState = { transactionId: 'owner-before', status: 'T' }
    let attemptedStaleRollback = false
    const client = stubPostgres(
      (statement) => {
        const { text } = statement
        if (text.startsWith('COMMIT; BEGIN; SAVEPOINT recovery;')) {
          state.transactionId = 'replacement-owner'
          state.status = 'E'
          throw Object.assign(new Error('batch failed'), { code: '22012' })
        }
        if (text === 'ROLLBACK TO SAVEPOINT recovery') {
          state.status = 'T'
          return result('ROLLBACK')
        }
        if (text.startsWith('ROLLBACK TO SAVEPOINT drg_')) {
          attemptedStaleRollback = true
          return result('ROLLBACK')
        }
        if (text === 'SELECT 1') return result('SELECT', [{ value: 1 }])
        if (text.startsWith('INSERT INTO')) return result('INSERT', [{ id: 'receipt-id' }])
        if (text.startsWith('update')) return result('UPDATE', [], 1)
        return schemaStatement(statement) ?? controlStatement(statement)
      },
      true,
      state
    )
    const trx = await client.transaction()
    try {
      const originalError = new Error('preserve the work error')
      const operationWithRecovery = {
        ...operation,
        work: async (context: { trx: TransactionClientContract }) => {
          try {
            await context.trx.rawQuery('COMMIT; BEGIN; SAVEPOINT recovery; SELECT 1 / 0')
          } catch {
            await context.trx.rawQuery('ROLLBACK TO SAVEPOINT recovery')
          }
          throw originalError
        },
      }
      const [outcome] = await Promise.allSettled([
        guard.executeIn(trx, operationWithRecovery, makeOperationInput(4)),
      ])
      assert.equal(outcome.status, 'rejected')
      if (outcome.status === 'rejected') assert.equal(outcome.reason, originalError)
      assert.isFalse(attemptedStaleRollback)
      await trx.rawQuery('SELECT 1')
    } finally {
      await trx.rollback()
    }
  })

  test('verifies owner identity after rolling back a nested savepoint', async ({ assert }) => {
    const state: DriverState = { transactionId: 'owner-before', status: 'T' }
    let rolledBack = false
    let releasedAfterRollback = false
    const client = stubPostgres(
      (statement) => {
        const { text } = statement
        if (text.startsWith('SAVEPOINT drg_nested_probe')) return result('SAVEPOINT')
        if (text.startsWith('ROLLBACK TO SAVEPOINT drg_')) {
          rolledBack = true
          state.transactionId = 'replacement-owner'
          return result('ROLLBACK')
        }
        if (text.startsWith('RELEASE SAVEPOINT drg_') && rolledBack) {
          releasedAfterRollback = true
          return result('RELEASE')
        }
        if (text === 'SELECT 1') return result('SELECT', [{ value: 1 }])
        if (text.startsWith('INSERT INTO')) return result('INSERT', [{ id: 'receipt-id' }])
        if (text.startsWith('update')) return result('UPDATE', [], 1)
        return schemaStatement(statement) ?? controlStatement(statement)
      },
      true,
      state
    )
    const trx = await client.transaction()
    try {
      const originalError = new Error('preserve the work error')
      const operationWithNestedSavepoint = {
        ...operation,
        work: async (context: { trx: TransactionClientContract }) => {
          await context.trx.rawQuery('SAVEPOINT drg_nested_probe')
          throw originalError
        },
      }
      const [outcome] = await Promise.allSettled([
        guard.executeIn(trx, operationWithNestedSavepoint, makeOperationInput(5)),
      ])
      assert.equal(outcome.status, 'rejected')
      if (outcome.status === 'rejected') assert.equal(outcome.reason, originalError)
      assert.isTrue(rolledBack)
      assert.isFalse(releasedAfterRollback)
      await trx.rawQuery('SELECT 1')
    } finally {
      await trx.rollback()
    }
  })

  test('checks uncertain owner identity at the operation completion checkpoint', async ({
    assert,
  }) => {
    const state: DriverState = { transactionId: 'owner-before', status: 'T' }
    const client = stubPostgres(
      (statement) => {
        const { text } = statement
        if (text.startsWith('COMMIT; BEGIN; SAVEPOINT recovery;')) {
          state.transactionId = 'replacement-owner'
          state.status = 'E'
          throw Object.assign(new Error('batch failed'), { code: '22012' })
        }
        if (text === 'ROLLBACK TO SAVEPOINT recovery') {
          state.status = 'T'
          return result('ROLLBACK')
        }
        if (text === 'SELECT 1') return result('SELECT', [{ value: 1 }])
        if (text.startsWith('INSERT INTO')) return result('INSERT', [{ id: 'receipt-id' }])
        if (text.startsWith('update')) return result('UPDATE', [], 1)
        return schemaStatement(statement) ?? controlStatement(statement)
      },
      true,
      state
    )
    const trx = await client.transaction()
    try {
      const recoversAndReturns = {
        ...operation,
        work: async (context: { trx: TransactionClientContract }) => {
          try {
            await context.trx.rawQuery('COMMIT; BEGIN; SAVEPOINT recovery; SELECT 1 / 0')
          } catch {
            await context.trx.rawQuery('ROLLBACK TO SAVEPOINT recovery')
          }
          return { saved: true }
        },
      }
      const [outcome] = await Promise.allSettled([
        guard.executeIn(trx, recoversAndReturns, makeOperationInput(6)),
      ])
      assert.equal(readOutcomeCode(outcome), 'E_TRANSACTION_LOST')
      await trx.rawQuery('SELECT 1')
    } finally {
      await trx.rollback()
    }
  })

  test('uses the driver 25P02 for a known failed owner and fails closed if the probe returns', async ({
    assert,
  }) => {
    for (const probeOutcome of ['throws', 'returns'] as const) {
      const state: DriverState = { transactionId: 'original-owner', status: 'T' }
      const nativeAborted = Object.assign(new Error('current transaction is aborted'), {
        code: '25P02',
      })
      let accessCalls = 0
      const client = stubPostgres(
        (statement) => {
          const { text } = statement
          if (text === 'SELECT host_failure') {
            state.status = 'E'
            throw Object.assign(new Error('host statement failed'), { code: '22012' })
          }
          if (text === 'SELECT 1' && state.status === 'E') {
            if (probeOutcome === 'throws') throw nativeAborted
            return result('SELECT', [{ value: 1 }])
          }
          if (text.startsWith('INSERT INTO')) return result('INSERT', [{ id: 'receipt-id' }])
          if (text.startsWith('update')) return result('UPDATE', [], 1)
          if (text.startsWith('select')) return result('SELECT')
          return schemaStatement(statement) ?? controlStatement(statement)
        },
        true,
        state
      )
      const trx = await client.transaction()
      try {
        guard.assertSupportedConnection(trx)
        const guarded = {
          ...operation,
          authorizeAccess: () => {
            accessCalls++
          },
        }
        await guard.executeIn(trx, guarded, makeOperationInput(7))
        const accessCallsBeforeFailure = accessCalls
        await trx.rawQuery('SELECT host_failure').catch(() => {})

        const [outcome] = await Promise.allSettled([
          guard.executeIn(trx, guarded, makeOperationInput(8)),
        ])
        if (probeOutcome === 'throws') {
          assert.equal(outcome.status, 'rejected')
          if (outcome.status === 'rejected') assert.equal(outcome.reason, nativeAborted)
        } else {
          assert.equal(readOutcomeCode(outcome), 'E_TRANSACTION_LOST')
        }
        assert.equal(accessCalls, accessCallsBeforeFailure)
      } finally {
        await trx.rollback()
      }
    }
  })
})
