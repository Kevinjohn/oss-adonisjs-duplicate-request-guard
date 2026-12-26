import { test } from '@japa/runner'
import { EventEmitter } from 'node:events'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import {
  PostgresConnectionWatcher,
  transactionCommands,
} from '../src/postgres_connection_watcher.ts'
import type { DriverConnection, KnexClient, KnexQuery } from '../src/connection_watcher.ts'

test('PostgreSQL transaction scanner recognizes boundaries and savepoint variants', ({
  assert,
}) => {
  assert.deepEqual(
    transactionCommands(
      'BEGIN; START TRANSACTION; COMMIT; END; ABORT; PREPARE TRANSACTION x; SAVEPOINT x; RELEASE SAVEPOINT x; ROLLBACK; ROLLBACK TO x; ROLLBACK TO SAVEPOINT x; ROLLBACK WORK TO SAVEPOINT x; ROLLBACK TRANSACTION TO x; SAVEPOINT "a""b"; RELEASE "a""b"'
    ),
    [
      { kind: 'begin' },
      { kind: 'begin' },
      { kind: 'end' },
      { kind: 'end' },
      { kind: 'end' },
      { kind: 'end' },
      { kind: 'savepoint', savepoint: 'x' },
      { kind: 'release', savepoint: 'x' },
      { kind: 'end', savepoint: undefined },
      { kind: 'rollback_to', savepoint: 'x' },
      { kind: 'rollback_to', savepoint: 'x' },
      { kind: 'rollback_to', savepoint: 'x' },
      { kind: 'rollback_to', savepoint: 'x' },
      { kind: 'savepoint', savepoint: 'a"b' },
      { kind: 'release', savepoint: 'a"b' },
    ]
  )
  assert.deepEqual(
    transactionCommands(
      'SAVEPOINT a©; ROLLBACK TO a©; SELECT $tag©$ COMMIT;$tag©$; -- comment\rCOMMIT'
    ),
    [
      { kind: 'savepoint', savepoint: 'a©' },
      { kind: 'rollback_to', savepoint: 'a©' },
      { kind: 'end' },
    ]
  )
})

test('PostgreSQL transaction scanner ignores commands inside SQL literals and comments', ({
  assert,
}) => {
  assert.deepEqual(
    transactionCommands(
      String.raw`SELECT 'COMMIT; ROLLBACK TO hidden', E'escaped \' COMMIT; still string', U&'escaped \0061 COMMIT; still string', $$COMMIT;$$, $tag$ROLLBACK;$tag$ /* outer /* nested COMMIT; */ comment */ -- COMMIT;
      SELECT 1; ROLLBACK WORK TO "quoted"; RELEASE SAVEPOINT "saved"; SELECT 'slash \'; COMMIT`
    ),
    [
      { kind: 'rollback_to', savepoint: 'quoted' },
      { kind: 'release', savepoint: 'saved' },
      { kind: 'end' },
    ]
  )
})

test('recognizes SQL routine bodies without treating CREATE TABLE names as an atomic body', ({
  assert,
}) => {
  assert.deepEqual(
    transactionCommands(
      `CREATE TABLE begin (atomic integer);
       COMMIT;
       CREATE OR REPLACE FUNCTION begin(atomic integer) RETURNS integer
         LANGUAGE SQL AS $$ SELECT 1; $$;
       CREATE PROCEDURE sample() LANGUAGE SQL BEGIN /* boundary comment */ ATOMIC
         SELECT CASE WHEN true THEN 1 ELSE 0 END;
         SELECT 2;
       END;
       ROLLBACK;`
    ),
    [{ kind: 'end' }, { kind: 'end', savepoint: undefined }]
  )
})

test('routine argument and return declarations do not swallow transaction statements', ({
  assert,
}) => {
  assert.deepEqual(
    transactionCommands(`
      CREATE FUNCTION signature_example(begin atomic) RETURNS integer LANGUAGE SQL AS 'SELECT 1';
      SAVEPOINT host_checkpoint;
      CREATE FUNCTION result_example() RETURNS TABLE(begin atomic) LANGUAGE SQL AS 'SELECT NULL::atomic';
      COMMIT; BEGIN;
    `),
    [{ kind: 'savepoint', savepoint: 'host_checkpoint' }, { kind: 'end' }, { kind: 'begin' }]
  )
})

function makeWatcherHarness(
  status: 'I' | 'T' | 'E' | null | (() => 'I' | 'T' | 'E' | null) = 'T',
  exposesProtocol = true
) {
  let currentStatus: 'I' | 'T' | 'E' | null = typeof status === 'function' ? 'T' : status
  const pool = new EventEmitter()
  const queries = new EventEmitter()
  const client = {
    pool,
    on: (event: string, listener: (...args: unknown[]) => void) => queries.on(event, listener),
  } as unknown as KnexClient
  const protocol = new EventEmitter()
  const connection = {
    __knexUid: 'watcher-connection',
    ...(exposesProtocol ? { connection: protocol } : {}),
    getTransactionStatus: typeof status === 'function' ? status : () => currentStatus,
  } satisfies DriverConnection
  const watcher = new PostgresConnectionWatcher()
  watcher.watch(client)
  watcher.watch(client)
  pool.emit('acquireSuccess', 1, connection)
  watcher.bind(client, connection)
  return {
    client,
    connection,
    protocol,
    pool,
    queries,
    watcher,
    setStatus(value: 'I' | 'T' | 'E' | null) {
      currentStatus = value
    },
    query(sql: string, queryContext: boolean | undefined = true) {
      const event: KnexQuery = {
        __knexUid: connection.__knexUid,
        __knexTxId: 'watcher-transaction',
        sql,
        ...(queryContext === true ? { queryContext: {} } : {}),
      }
      return event
    },
  }
}

function commandResponse(sql: string) {
  const command = transactionCommands(sql).at(-1)
  if (!command) return {}
  const tag =
    command.kind === 'rollback_to' || command.kind === 'end'
      ? 'ROLLBACK'
      : command.kind.toUpperCase()
  return { command: tag }
}

test('PostgreSQL watcher validates transaction identity and keeps ended leases lost', async ({
  assert,
}) => {
  const harness = makeWatcherHarness()
  let transactionId = '42'
  const trx = {
    rawQuery: async () => ({ rows: [{ transaction_id: transactionId }] }),
  } as unknown as TransactionClientContract
  const savepoint = harness.query('SAVEPOINT drg_owner')
  harness.queries.emit('query', savepoint)
  harness.queries.emit('query-response', commandResponse(savepoint.sql), savepoint)
  assert.isTrue(await harness.watcher.verifyTransaction(trx, harness.connection))
  assert.isTrue(await harness.watcher.verifyTransaction(trx, harness.connection))
  assert.isTrue(harness.watcher.isOpen(harness.connection))

  transactionId = '43'
  const unknownBoundary = harness.query('SAVEPOINT later')
  harness.queries.emit('query', unknownBoundary)
  assert.isFalse(await harness.watcher.verifyTransaction(trx, harness.connection))
  assert.isTrue(harness.watcher.isLost(harness.connection))

  const replacement = harness.query('BEGIN')
  harness.queries.emit('query', replacement)
  harness.queries.emit('query-response', commandResponse(replacement.sql), replacement)
  assert.isFalse(harness.watcher.isOpen(harness.connection))
  harness.pool.emit('release', harness.connection)
  harness.pool.emit('acquireSuccess', 2, harness.connection)
  harness.watcher.bind(harness.client, harness.connection)
  assert.isFalse(harness.watcher.isLost(harness.connection))
})

test('PostgreSQL watcher tracks savepoint cleanup and verifies an observed transaction', async ({
  assert,
}) => {
  const harness = makeWatcherHarness()
  const trx = {
    rawQuery: async () => ({ rows: [{ transaction_id: '42' }] }),
  } as unknown as TransactionClientContract
  for (const sql of ['SAVEPOINT drg_owner', 'SAVEPOINT "trx_1"']) {
    const query = harness.query(sql)
    harness.queries.emit('query', query)
    harness.queries.emit('query-response', commandResponse(query.sql), query)
  }
  const rollback = harness.query('ROLLBACK WORK TO SAVEPOINT "trx_1"')
  harness.queries.emit('query', rollback)
  harness.queries.emit('query-response', commandResponse(rollback.sql), rollback)
  assert.isTrue(harness.watcher.isOpen(harness.connection))

  const invalidatesCleanup = harness.query('RELEASE SAVEPOINT drg_owner')
  harness.queries.emit('query', invalidatesCleanup)
  harness.queries.emit(
    'query-response',
    commandResponse(invalidatesCleanup.sql),
    invalidatesCleanup
  )
  assert.isFalse(harness.watcher.isLost(harness.connection))
  assert.isFalse(harness.watcher.isOpen(harness.connection))
  assert.isTrue(await harness.watcher.verifyTransaction(trx, harness.connection))
  assert.isTrue(harness.watcher.isOpen(harness.connection))

  const aborted = makeWatcherHarness()
  const abortedTrx = {
    rawQuery: async () => ({ rows: [{ transaction_id: '42' }] }),
  } as unknown as TransactionClientContract
  const failedScope = aborted.query('SAVEPOINT drg_failed')
  aborted.queries.emit('query', failedScope)
  aborted.queries.emit('query-response', commandResponse(failedScope.sql), failedScope)
  assert.isTrue(await aborted.watcher.verifyTransaction(abortedTrx, aborted.connection))
  assert.isFalse(aborted.watcher.isLost(aborted.connection))
  aborted.setStatus('E')
  const failedStatement = aborted.query('SELECT failed')
  aborted.queries.emit(
    'query-error',
    Object.assign(new Error('aborted transaction'), { code: '25P02' }),
    failedStatement
  )
  assert.isTrue(aborted.watcher.isFailedTransaction(aborted.connection))
  assert.isTrue(aborted.watcher.isKnownFailedTransaction(aborted.connection))

  const rolledBack = makeWatcherHarness()
  for (const name of ['drg_owner', 'drg_nested']) {
    const query = rolledBack.query(`SAVEPOINT ${name}`)
    rolledBack.queries.emit('query', query)
    rolledBack.queries.emit('query-response', commandResponse(query.sql), query)
  }
  const toOwner = rolledBack.query('ROLLBACK TO SAVEPOINT drg_owner')
  rolledBack.queries.emit('query', toOwner)
  rolledBack.queries.emit('query-response', commandResponse(toOwner.sql), toOwner)
  assert.isFalse(rolledBack.watcher.isLost(rolledBack.connection))
  assert.isFalse(rolledBack.watcher.isOpen(rolledBack.connection))
  assert.isTrue(await rolledBack.watcher.verifyTransaction(trx, rolledBack.connection))
  assert.isTrue(rolledBack.watcher.isOpen(rolledBack.connection))

  const missingTarget = makeWatcherHarness()
  const owned = missingTarget.query('SAVEPOINT drg_owner')
  missingTarget.queries.emit('query', owned)
  missingTarget.queries.emit('query-response', commandResponse(owned.sql), owned)
  const missing = missingTarget.query('ROLLBACK TO no_such_savepoint')
  missingTarget.queries.emit('query', missing)
  missingTarget.queries.emit('query-response', commandResponse(missing.sql), missing)
  assert.isFalse(missingTarget.watcher.isLost(missingTarget.connection))
  assert.isFalse(missingTarget.watcher.isOpen(missingTarget.connection))

  const nestedHost = makeWatcherHarness()
  for (const name of ['host_before', 'host_after']) {
    const query = nestedHost.query(`SAVEPOINT ${name}`)
    nestedHost.queries.emit('query', query)
    nestedHost.queries.emit('query-response', commandResponse(query.sql), query)
  }
  const hostRollback = nestedHost.query('ROLLBACK TO host_before')
  nestedHost.queries.emit('query', hostRollback)
  nestedHost.queries.emit('query-response', commandResponse(hostRollback.sql), hostRollback)
  assert.isTrue(nestedHost.watcher.isOpen(nestedHost.connection))

  const releaseHost = makeWatcherHarness()
  for (const name of ['host_before', 'host_after']) {
    const query = releaseHost.query(`SAVEPOINT ${name}`)
    releaseHost.queries.emit('query', query)
    releaseHost.queries.emit('query-response', commandResponse(query.sql), query)
  }
  const releaseAncestor = releaseHost.query('RELEASE SAVEPOINT host_before')
  releaseHost.queries.emit('query', releaseAncestor)
  releaseHost.queries.emit('query-response', commandResponse(releaseAncestor.sql), releaseAncestor)
  assert.isTrue(releaseHost.watcher.isOpen(releaseHost.connection))

  const emptyStack = makeWatcherHarness()
  const rollbackMissing = emptyStack.query('ROLLBACK TO absent')
  emptyStack.queries.emit('query', rollbackMissing)
  emptyStack.queries.emit('query-response', commandResponse(rollbackMissing.sql), rollbackMissing)
  assert.isTrue(emptyStack.watcher.isOpen(emptyStack.connection))
  const releaseMissing = emptyStack.query('RELEASE absent')
  emptyStack.queries.emit('query', releaseMissing)
  emptyStack.queries.emit('query-response', commandResponse(releaseMissing.sql), releaseMissing)
  assert.isTrue(emptyStack.watcher.isOpen(emptyStack.connection))

  const xidConfirmed = makeWatcherHarness(null)
  const xidTrx = {
    rawQuery: async () => ({ rows: [{ transaction_id: '44' }] }),
  } as unknown as TransactionClientContract
  const establishOwner = xidConfirmed.query('SAVEPOINT host_owner')
  xidConfirmed.queries.emit('query', establishOwner)
  xidConfirmed.queries.emit('query-response', commandResponse(establishOwner.sql), establishOwner)
  assert.isTrue(await xidConfirmed.watcher.verifyTransaction(xidTrx, xidConfirmed.connection))
  const releaseOwner = xidConfirmed.query('RELEASE SAVEPOINT host_owner')
  xidConfirmed.queries.emit('query', releaseOwner)
  xidConfirmed.queries.emit('query-response', commandResponse(releaseOwner.sql), releaseOwner)
  xidConfirmed.setStatus('E')
  const failedWithinXid = xidConfirmed.query('SELECT failed')
  xidConfirmed.queries.emit(
    'query-error',
    Object.assign(new Error('aborted transaction'), { code: '25P02' }),
    failedWithinXid
  )
  xidConfirmed.setStatus(null)
  assert.isFalse(xidConfirmed.watcher.isOpen(xidConfirmed.connection))
  const untrackedRollback = xidConfirmed.query('ROLLBACK TO missing')
  xidConfirmed.queries.emit('query', untrackedRollback)
  xidConfirmed.queries.emit(
    'query-response',
    commandResponse(untrackedRollback.sql),
    untrackedRollback
  )
  assert.isTrue(xidConfirmed.watcher.isOpen(xidConfirmed.connection))
  const directRollback = emptyStack.query('ROLLBACK TO absent', false)
  emptyStack.queries.emit('query', directRollback)
  assert.isTrue(emptyStack.watcher.isOpen(emptyStack.connection))

  const unverified = makeWatcherHarness(null)
  const observe = (sql: string) => {
    const query = unverified.query(sql)
    unverified.queries.emit('query', query)
    unverified.queries.emit('query-response', commandResponse(query.sql), query)
  }
  observe('SAVEPOINT host_before')
  observe('SAVEPOINT host_after')
  observe('ROLLBACK TO host_before')
  observe('ROLLBACK TO missing')
  observe('ROLLBACK TO missing')
  observe('SAVEPOINT host_before')
  observe('SAVEPOINT host_after')
  observe('RELEASE SAVEPOINT host_before')
  observe('RELEASE missing')
  assert.isFalse(unverified.watcher.isLost(unverified.connection))
  assert.isFalse(unverified.watcher.isOpen(unverified.connection))
})

test('PostgreSQL watcher corroborates ambiguous SQL endings with backend command tags', async ({
  assert,
}) => {
  const harness = makeWatcherHarness('T', false)
  const trx = {
    rawQuery: async () => ({ rows: [{ transaction_id: '44' }] }),
  } as unknown as TransactionClientContract
  const observe = (sql: string, command: string) => {
    const query = harness.query(sql)
    harness.queries.emit('query', query)
    harness.queries.emit('query-response', { command }, query)
  }

  observe('SAVEPOINT drg_owner', 'SAVEPOINT')
  assert.isTrue(await harness.watcher.verifyTransaction(trx, harness.connection))
  const failedBoundary = harness.query('COMMIT; BEGIN; SAVEPOINT recovery; SELECT 1 / 0')
  harness.queries.emit('query', failedBoundary)
  harness.setStatus('E')
  harness.queries.emit(
    'query-error',
    Object.assign(new Error('statement failed'), { code: '22012' }),
    failedBoundary
  )
  harness.setStatus('T')
  observe('ROLLBACK TO recovery', 'ROLLBACK')
  assert.isFalse(harness.watcher.isOpen(harness.connection))

  observe('ROLLBACK TO missing', 'SELECT')
  assert.isTrue(harness.watcher.isOpen(harness.connection))
  assert.isTrue(await harness.watcher.verifyTransaction(trx, harness.connection))
})

test('PostgreSQL watcher observes pre-bind pool events and Knex direct savepoint commands', ({
  assert,
}) => {
  const harness = makeWatcherHarness()
  harness.queries.emit('query', { sql: 'COMMIT;' })
  const unknownConnection = harness.query('BEGIN')
  unknownConnection.__knexUid = 'not-acquired'
  harness.queries.emit('query', unknownConnection)
  harness.queries.emit('query-response', commandResponse(unknownConnection.sql), unknownConnection)
  harness.pool.emit('release', { __knexUid: 'not-acquired' })

  const directSavepoint = harness.query('SAVEPOINT "trx_2"', false)
  harness.queries.emit('query', directSavepoint)
  const directRelease = harness.query('RELEASE SAVEPOINT "trx_2"', false)
  harness.queries.emit('query', directRelease)
  assert.isTrue(harness.watcher.isOpen(harness.connection))
})

test('PostgreSQL watcher handles failed identity probes and driver errors', async ({ assert }) => {
  for (const code of ['25P01', '25P02']) {
    const harness = makeWatcherHarness()
    const trx = {
      rawQuery: async () => {
        throw Object.assign(new Error('transaction probe failed'), { code })
      },
    } as unknown as TransactionClientContract
    const unknownBoundary = harness.query('SAVEPOINT probe')
    harness.queries.emit('query', unknownBoundary)
    assert.isFalse(await harness.watcher.verifyTransaction(trx, harness.connection))
    assert.equal(harness.watcher.isLost(harness.connection), code === '25P01')
  }

  const recoverable = makeWatcherHarness()
  const ownerTrx = {
    rawQuery: async () => ({ rows: [{ transaction_id: '43' }] }),
  } as unknown as TransactionClientContract
  const ownerSavepoint = recoverable.query('SAVEPOINT host_recovery')
  recoverable.queries.emit('query', ownerSavepoint)
  recoverable.queries.emit('query-response', commandResponse(ownerSavepoint.sql), ownerSavepoint)
  assert.isTrue(await recoverable.watcher.verifyTransaction(ownerTrx, recoverable.connection))
  recoverable.setStatus('E')
  const failedQuery = recoverable.query('SELECT failed')
  recoverable.queries.emit(
    'query-error',
    Object.assign(new Error('aborted transaction'), { code: '25P02' }),
    failedQuery
  )
  assert.isFalse(recoverable.watcher.isLost(recoverable.connection))
  assert.isFalse(await recoverable.watcher.verifyTransaction(ownerTrx, recoverable.connection))
  recoverable.setStatus('T')
  const rollback = recoverable.query('ROLLBACK TO SAVEPOINT host_recovery')
  recoverable.queries.emit('query', rollback)
  recoverable.queries.emit('query-response', commandResponse(rollback.sql), rollback)
  assert.isTrue(await recoverable.watcher.verifyTransaction(ownerTrx, recoverable.connection))
  assert.isTrue(recoverable.watcher.isOpen(recoverable.connection))

  const atomicBatch = makeWatcherHarness()
  const atomicOwner = {
    rawQuery: async () => ({ rows: [{ transaction_id: '43' }] }),
  } as unknown as TransactionClientContract
  const hostPoint = atomicBatch.query('SAVEPOINT host_before')
  atomicBatch.queries.emit('query', hostPoint)
  atomicBatch.queries.emit('query-response', commandResponse(hostPoint.sql), hostPoint)
  assert.isTrue(await atomicBatch.watcher.verifyTransaction(atomicOwner, atomicBatch.connection))
  const atomicSql =
    'CREATE FUNCTION atomic_body() RETURNS integer LANGUAGE SQL BEGIN ATOMIC SELECT CASE WHEN true THEN 1 ELSE 0 END; END; ROLLBACK TO host_before'
  const atomicAndRollback = atomicBatch.query(atomicSql)
  atomicBatch.queries.emit('query', atomicAndRollback)
  atomicBatch.setStatus('T')
  atomicBatch.queries.emit(
    'query-response',
    [{ command: 'CREATE FUNCTION' }, { command: 'ROLLBACK' }],
    atomicAndRollback
  )
  assert.isFalse(atomicBatch.watcher.isLost(atomicBatch.connection))
  assert.isTrue(atomicBatch.watcher.isOpen(atomicBatch.connection))
  assert.isTrue(await atomicBatch.watcher.verifyTransaction(atomicOwner, atomicBatch.connection))
  assert.isTrue(atomicBatch.watcher.isOpen(atomicBatch.connection))

  const ambiguous = makeWatcherHarness()
  const originalOwner = {
    rawQuery: async () => ({ rows: [{ transaction_id: '43' }] }),
  } as unknown as TransactionClientContract
  const establishOwner = ambiguous.query('SAVEPOINT host_before')
  ambiguous.queries.emit('query', establishOwner)
  ambiguous.queries.emit('query-response', commandResponse(establishOwner.sql), establishOwner)
  assert.isTrue(await ambiguous.watcher.verifyTransaction(originalOwner, ambiguous.connection))
  ambiguous.setStatus('E')
  const partialBoundary = ambiguous.query('COMMIT; BEGIN; SAVEPOINT host_recovery; SELECT 1 / 0')
  ambiguous.queries.emit('query', partialBoundary)
  ambiguous.protocol.emit('commandComplete', { text: 'COMMIT' })
  ambiguous.queries.emit(
    'query-error',
    Object.assign(new Error('division by zero'), { code: '22012' }),
    partialBoundary
  )
  assert.isTrue(ambiguous.watcher.isFailedTransaction(ambiguous.connection))
  assert.isFalse(ambiguous.watcher.isKnownFailedTransaction(ambiguous.connection))
  ambiguous.setStatus('T')
  const rollbackReplacement = ambiguous.query('ROLLBACK TO SAVEPOINT host_recovery')
  ambiguous.queries.emit('query', rollbackReplacement)
  ambiguous.queries.emit(
    'query-response',
    commandResponse(rollbackReplacement.sql),
    rollbackReplacement
  )
  const replacementOwner = {
    rawQuery: async () => ({ rows: [{ transaction_id: '44' }] }),
  } as unknown as TransactionClientContract
  assert.isFalse(await ambiguous.watcher.verifyTransaction(replacementOwner, ambiguous.connection))
  assert.isTrue(ambiguous.watcher.isLost(ambiguous.connection))

  const noOriginalXid = makeWatcherHarness()
  const uncertainBoundary = noOriginalXid.query('COMMIT; BEGIN; SAVEPOINT recovery; SELECT 1 / 0')
  noOriginalXid.queries.emit('query', uncertainBoundary)
  noOriginalXid.protocol.emit('commandComplete', { text: 'COMMIT' })
  noOriginalXid.setStatus('E')
  noOriginalXid.queries.emit(
    'query-error',
    Object.assign(new Error('division by zero'), { code: '22012' }),
    uncertainBoundary
  )
  noOriginalXid.setStatus('T')
  const recover = noOriginalXid.query('ROLLBACK TO recovery')
  noOriginalXid.queries.emit('query', recover)
  noOriginalXid.queries.emit('query-response', commandResponse(recover.sql), recover)
  let probed = false
  const unowned = {
    rawQuery: async () => {
      probed = true
      return { rows: [{ transaction_id: '44' }] }
    },
  } as unknown as TransactionClientContract
  assert.isFalse(await noOriginalXid.watcher.verifyTransaction(unowned, noOriginalXid.connection))
  assert.isTrue(noOriginalXid.watcher.isLost(noOriginalXid.connection))
  assert.isFalse(probed)

  const failed = makeWatcherHarness('I')
  const query = failed.query('SELECT failed')
  failed.queries.emit('query-error', Object.assign(new Error('ended'), { code: '25P01' }), query)
  assert.isTrue(failed.watcher.isLost(failed.connection))
  assert.isFalse(failed.watcher.isOpen(failed.connection))

  const idle = makeWatcherHarness()
  const owned = idle.query('SAVEPOINT owner')
  idle.queries.emit('query', owned)
  idle.queries.emit('query-response', commandResponse(owned.sql), owned)
  idle.setStatus('I')
  assert.isFalse(await idle.watcher.verifyTransaction(ownerTrx, idle.connection))
  assert.isTrue(idle.watcher.isLost(idle.connection))

  const otherError = makeWatcherHarness()
  const statement = otherError.query('SELECT failed')
  otherError.queries.emit(
    'query-error',
    Object.assign(new Error('permission'), { code: '42501' }),
    statement
  )
  assert.isFalse(otherError.watcher.isLost(otherError.connection))

  const ended = makeWatcherHarness('I')
  const nonTransactionError = ended.query('SELECT failed')
  ended.queries.emit(
    'query-error',
    Object.assign(new Error('ended'), { code: '42501' }),
    nonTransactionError
  )
  assert.isTrue(ended.watcher.isLost(ended.connection))

  const noIdentity = makeWatcherHarness()
  const emptyTrx = {
    rawQuery: async () => ({ rows: [] }),
  } as unknown as TransactionClientContract
  const unknown = noIdentity.query('SAVEPOINT probe')
  noIdentity.queries.emit('query', unknown)
  assert.isFalse(await noIdentity.watcher.verifyTransaction(emptyTrx, noIdentity.connection))

  const unreadableStatus = makeWatcherHarness(() => {
    throw new Error('status unavailable')
  })
  const validTrx = {
    rawQuery: async () => ({ rows: [{ transaction_id: '44' }] }),
  } as unknown as TransactionClientContract
  const savepoint = unreadableStatus.query('SAVEPOINT probe')
  unreadableStatus.queries.emit('query', savepoint)
  unreadableStatus.queries.emit('query-response', commandResponse(savepoint.sql), savepoint)
  assert.isTrue(
    await unreadableStatus.watcher.verifyTransaction(validTrx, unreadableStatus.connection)
  )

  const unexpected = makeWatcherHarness()
  const denied = Object.assign(new Error('permission denied'), { code: '42501' })
  const badTrx = {
    rawQuery: async () => {
      throw denied
    },
  } as unknown as TransactionClientContract
  const probe = unexpected.query('SAVEPOINT probe')
  unexpected.queries.emit('query', probe)
  const failure = await unexpected.watcher
    .verifyTransaction(badTrx, unexpected.connection)
    .catch((error: unknown) => error)
  assert.strictEqual(failure, denied)
})

test('protocol completion distinguishes failed batches with executed and skipped boundaries', async ({
  assert,
}) => {
  for (const observed of ['skipped', 'completed', 'unmatched'] as const) {
    const harness = makeWatcherHarness()
    const original = {
      rawQuery: async () => ({ rows: [{ transaction_id: '43' }] }),
    } as unknown as TransactionClientContract
    assert.isTrue(await harness.watcher.verifyTransaction(original, harness.connection))
    const statement = harness.query('SELECT 1 / 0; COMMIT; BEGIN; SELECT 1 / 0')
    harness.queries.emit('query', statement)
    harness.protocol.emit('commandComplete', { text: 'SELECT 1' })
    if (observed === 'completed') harness.protocol.emit('commandComplete', { text: 'COMMIT' })
    if (observed === 'unmatched') harness.protocol.emit('commandComplete', { text: 'RELEASE' })
    harness.queries.emit(
      'query-error',
      Object.assign(new Error('division by zero'), { code: '22012' }),
      statement
    )
    assert.isTrue(harness.watcher.isFailedTransaction(harness.connection))
    assert.equal(
      harness.watcher.isKnownFailedTransaction(harness.connection),
      observed === 'skipped'
    )
  }
})

test('backend boundaries invalidate cached ownership even when the scanner found no commands', async ({
  assert,
}) => {
  const harness = makeWatcherHarness()
  let transactionId = 'original'
  let identityProbes = 0
  const trx = {
    rawQuery: async () => {
      identityProbes++
      return { rows: [{ transaction_id: transactionId }] }
    },
  } as unknown as TransactionClientContract
  assert.isTrue(await harness.watcher.verifyTransaction(trx, harness.connection))
  const statement = harness.query('SELECT legacy_statement()')
  harness.queries.emit('query', statement)
  harness.protocol.emit('commandComplete', { text: 'COMMIT' })
  harness.protocol.emit('commandComplete', { text: 'BEGIN' })
  transactionId = 'successor'
  harness.queries.emit('query-response', { command: 'SELECT' }, statement)
  assert.isFalse(harness.watcher.isOpen(harness.connection))
  assert.isFalse(await harness.watcher.verifyTransaction(trx, harness.connection))
  assert.equal(identityProbes, 2)
  assert.isTrue(harness.watcher.isLost(harness.connection))
})
