import { InvalidArgumentsException, RuntimeException } from '@adonisjs/core/exceptions'
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import type { QueryClientContract, TransactionClientContract } from '@adonisjs/lucid/types/database'
import type {
  ChainableContract,
  DatabaseQueryBuilderContract,
} from '@adonisjs/lucid/types/querybuilder'
import { parseFrozenJson, serializeCanonicalJson } from './canonical_json.ts'
import {
  ConnectionWatcher,
  acquireBoundDriverConnection,
  type DriverConnection,
} from './connection_watcher.ts'
import { debug } from './debug.ts'
import {
  E_DUPLICATE_REQUEST_CONFLICT,
  E_DUPLICATE_REQUEST_IN_PROGRESS,
  E_INVALID_COMMAND_RESULT,
  E_INVALID_COMMAND_VALUE,
  E_RECEIPT_CORRUPT,
  E_RECEIPT_NOT_PENDING,
  E_RECEIPT_SCHEMA,
  E_RECEIPT_RETRY,
  E_UNAWAITED_NESTED_OPERATION,
  E_TRANSACTION_LOST,
} from './errors.ts'
import { internalHooks } from './internal_hooks.ts'
import { OperationFrameTracker, type Frame } from './operation_frame_tracker.ts'
import {
  assertPostgresReceiptTable,
  resolvePostgresReceiptTable,
  isPostgresIdentityConflict,
} from './postgres_receipt_schema.ts'
import {
  QUALIFIED_RECEIPTS_TABLE,
  ReceiptSchema,
  type VerifiedReceiptSchema,
} from './receipt_schema.ts'
import type {
  ExecuteInput,
  Operation,
  OperationContext,
  Outcome,
  PruneOptions,
  ReceiptLimits,
  ReceiptState,
} from './types.ts'
import { writerTracker, type LucidConnection } from './writer_tracker.ts'

export { internalHooks, writerTracker }

export { RECEIPTS_TABLE } from './receipt_schema.ts'

const SQLITE_DIALECT = 'better-sqlite3'

/** Receipts deleted per pruning transaction, so one statement never holds the writer lock for long. */
const PRUNE_BATCH_SIZE = 1000

/** A timer pause between pruning batches. Passes otherwise settle on microtasks alone. */
const PRUNE_PAUSE_MS = 10

const DEFAULT_LIMITS = {
  maxIdentityBytes: 1024,
  maxPayloadBytes: 64 * 1024,
  maxResultBytes: 64 * 1024,
}

function resolveLimits(limits: ReceiptLimits): Required<ReceiptLimits> {
  const resolved = { ...DEFAULT_LIMITS }
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof ReceiptLimits)[]) {
    const value = limits[key]
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new InvalidArgumentsException(
        `Request deduplication limits.${key} must be a positive safe integer`
      )
    }
    resolved[key] = value
  }
  return resolved
}

const refusePayload = (): never => {
  throw new E_INVALID_COMMAND_VALUE(
    'Command payload must be plain JSON data within the configured size limit'
  )
}
const refuseResult = (): never => {
  throw new E_INVALID_COMMAND_RESULT()
}

/**
 * The identity is bound to SQLite TEXT, stored as UTF-8: a lone surrogate would come back as U+FFFD,
 * so the retry could never match the stored row. The actor, operation name and scope reach the
 * stored identity only through JSON.stringify, which escapes lone surrogates.
 */
function assertIdentity(maxBytes: number, ...identity: unknown[]) {
  // An untyped host can forward a number or nothing at all: refuse it rather than throw a TypeError.
  if (
    !identity.every(
      (value) => typeof value === 'string' && (value.length > maxBytes || value.isWellFormed())
    )
  ) {
    throw new E_INVALID_COMMAND_VALUE(
      'Command id and request key must be well-formed Unicode strings'
    )
  }
  for (const value of identity) assertIdentitySize(value, maxBytes)
}

/** PostgreSQL's text protocol rejects U+0000 before a value can reach the receipt table. */
function assertPostgresIdentity(commandId: string, requestKey: string, scopeId: string) {
  if (commandId.includes('\0') || requestKey.includes('\0')) {
    throw new E_INVALID_COMMAND_VALUE('Command identity fields cannot contain U+0000 on PostgreSQL')
  }
  if (scopeId.includes('\0')) {
    throw new InvalidArgumentsException(
      'Request deduplication scopeId cannot contain U+0000 on PostgreSQL'
    )
  }
}

/** Whether a stored identity field is text within the limit, checked before allocating its JSON. */
function fitsIdentity(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === 'string' && value.length <= maxBytes && Buffer.byteLength(value) <= maxBytes
  )
}

/** Checks a client-supplied identity field: a wrong value is the client's mistake (400). */
function assertIdentitySize(value: unknown, maxBytes: number): asserts value is string {
  if (!fitsIdentity(value, maxBytes)) {
    throw new E_INVALID_COMMAND_VALUE(
      'Command identity fields must be text within the configured size limit'
    )
  }
}

/** Checks a host-supplied identity field: a wrong value is the host's mistake (500). */
function assertHostIdentity(
  value: unknown,
  maxBytes: number,
  field: string
): asserts value is string {
  if (!fitsIdentity(value, maxBytes)) {
    throw new InvalidArgumentsException(
      `Request deduplication ${field} must be text within limits.maxIdentityBytes (${maxBytes} bytes)`
    )
  }
}

/** Reads the stored state, including receipts from before the database checks were introduced. */
function readReceiptState(state: unknown): ReceiptState {
  if (state === 'pending' || state === 'completed') return state
  throw new E_RECEIPT_CORRUPT()
}

/** Rejects an unreadable stored result without exposing its contents in a parse error. */
function parseStoredResult<Result>(serialized: string | null, maxBytes: number): Result {
  if (serialized === null || Buffer.byteLength(serialized) > maxBytes) return refuseResult()
  try {
    return JSON.parse(serialized) as Result
  } catch {
    return refuseResult()
  }
}

/**
 * The file's real path. Only a file not created yet resolves through its directory's real path;
 * any other failure to inspect the path throws as it is, before the path is registered.
 */
function resolveDatabasePath(filename: string) {
  try {
    return realpathSync(filename)
  } catch (error) {
    // Any failure but a missing file (a loop, a file used as a directory, a permission) surfaces.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return join(realpathSync(dirname(resolve(filename))), basename(filename))
  }
}

function isPostgres(client: QueryClientContract | TransactionClientContract) {
  return client.dialect.name === 'postgres'
}

/** PostgreSQL table names are already quoted, including any dots or quotes in the schema name. */
function receiptTableReference(trx: TransactionClientContract, table: string) {
  // Lucid accepts raw table references at runtime but omits them from the from() signature.
  return isPostgres(trx) ? (trx.raw(table) as unknown as ChainableContract) : table
}

function identityCollation(trx: TransactionClientContract) {
  return isPostgres(trx) ? '' : ' COLLATE BINARY'
}

function postgresExactText(column: 'id' | 'state') {
  return `${column}::text COLLATE pg_catalog."C"`
}

/** The receipt to complete and the serialised result to store in it. */
interface CompleteReceiptInput {
  namespace: string
  commandId: string
  serialized: string
}

/**
 * Marks this namespace's pending receipt completed: exactly one pending row, or throw. Internal: not
 * re-exported from the package entry, and the exports map hides src/.
 */
export async function completeReceipt(
  trx: TransactionClientContract,
  { namespace, commandId, serialized }: CompleteReceiptInput,
  table = QUALIFIED_RECEIPTS_TABLE
) {
  const receipt = trx
    .from(receiptTableReference(trx, table))
    .whereRaw(`operation${identityCollation(trx)} = ?`, [namespace])
    .whereRaw(`command_id${identityCollation(trx)} = ?`, [commandId])
  if (isPostgres(trx)) void receipt.whereRaw(`${postgresExactText('state')} = 'pending'`)
  else void receipt.where('state', 'pending')
  const updatedRowCount = Number(
    await receipt.update({
      state: 'completed',
      result: serialized,
      updated_at: new Date().toISOString(),
    })
  )
  if (updatedRowCount !== 1) {
    debug('%j', { code: 'E_RECEIPT_NOT_PENDING', updatedRowCount: Math.min(updatedRowCount, 2) })
    throw new E_RECEIPT_NOT_PENDING()
  }
}

/** The nested operations started under this one that are still open. */
function listOpenChildFrames(frame: Frame) {
  return [...frame.children]
}

/** Marks the operation and every open operation nested under it aborted. */
function markFrameAborted(frames: OperationFrameTracker, frame: Frame) {
  frames.abort(frame)
  // The failure of the operation that aborts this one reports it, so a caller that dropped its
  // promise does not also get an unhandled rejection. This holds at every depth: an aborted
  // operation can settle before its own parent unwinds. An operation nothing aborts keeps its
  // rejection unhandled.
  void frame.returned?.catch(() => {})
  for (const child of listOpenChildFrames(frame)) markFrameAborted(frames, child)
}

/**
 * Before an operation rolls back: marks every nested operation still open, at any depth, as aborted, so
 * each stops at its next checkpoint, then waits for its direct children to settle (each waits for
 * its own). Until then this operation's savepoint stays open, so anything a nested operation wrote,
 * before or after the abort, is inside it and the rollback removes it. Returns the aborted direct
 * children's errors.
 */
async function abortChildren(frames: OperationFrameTracker, frame: Frame) {
  const openChildFrames = listOpenChildFrames(frame)
  for (const child of openChildFrames) {
    markFrameAborted(frames, child)
  }
  try {
    internalHooks.emitUnwind()
  } catch {
    // A test hook failure must leave the parent waiting for its children before rollback.
  }
  const childRunResults = await Promise.allSettled(openChildFrames.map((child) => child.run))
  return childRunResults.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
}

/** The input and replay policy captured synchronously when the operation starts. */
interface AdmittedInput<Payload, Result> extends ExecuteInput<Payload> {
  namespace: string
  payloadHash: string
  maxIdentityBytes: number
  maxResultBytes: number
  authorizeReplay: Operation<Payload, undefined, Result>['authorizeReplay']
}

function snapshotInput<Payload, Authorization, Result>(
  input: ExecuteInput<Payload>,
  operation: Operation<Payload, Authorization, Result>,
  options: ReceiptLimits,
  postgres: boolean
): AdmittedInput<Payload, Result> {
  const { name: operationName, authorizeReplay, replayVisibility } = operation
  if (
    authorizeReplay === undefined
      ? replayVisibility !== 'covered-by-access'
      : typeof authorizeReplay !== 'function' || replayVisibility !== undefined
  ) {
    throw new InvalidArgumentsException(
      "Operation must define either authorizeReplay or replayVisibility: 'covered-by-access'"
    )
  }
  const { maxIdentityBytes, maxPayloadBytes, maxResultBytes } = resolveLimits(options)
  const { actorId, scopeId, payload, requestIdentity } = input
  const commandId = requestIdentity?.commandId
  const requestKey = requestIdentity?.requestKey
  assertIdentity(maxIdentityBytes, commandId, requestKey)
  assertHostIdentity(actorId, maxIdentityBytes, 'actorId')
  assertHostIdentity(scopeId, maxIdentityBytes, 'scopeId')
  if (postgres) {
    assertPostgresIdentity(commandId as string, requestKey as string, scopeId)
  }
  assertHostIdentity(operationName, maxIdentityBytes, 'operation name')
  // A JSON tuple cannot be confused across the operation/actor boundary.
  const namespace = JSON.stringify([operationName, actorId])
  assertHostIdentity(namespace, maxIdentityBytes, 'operation/actor tuple')

  const serializedPayload = serializeCanonicalJson(payload, maxPayloadBytes, refusePayload, 1)
  // Keep the original canonical hash and depth for receipts created by earlier releases.
  const payloadHash = createHash('sha256')
    .update(`{"payload":${serializedPayload},"scopeId":${JSON.stringify(scopeId)}}`)
    .digest('hex')
  return {
    actorId,
    scopeId,
    payload: parseFrozenJson<Payload>(serializedPayload),
    requestIdentity: Object.freeze({ commandId, requestKey }),
    namespace,
    payloadHash,
    maxIdentityBytes,
    maxResultBytes,
    authorizeReplay,
    // Authorization stays opaque and lazy until a fresh receipt is reserved.
    get authorization() {
      return input.authorization
    },
  }
}

/** The operation outcome and its verified schema cookie, available to the transaction owner. */
interface TransactionRunResult<Result> {
  outcome: Outcome<Result>
  verifiedSchema?: VerifiedReceiptSchema
}

/** An operation to run on a transaction, with its input admitted once the transaction is claimed. */
interface TransactionRunInput<Payload, Authorization, Result> {
  trx: TransactionClientContract
  operation: Operation<Payload, Authorization, Result>
  admitInput: () => AdmittedInput<Payload, Result>
  /** Called with the operation's frame as soon as it is claimed, before any await. */
  onClaimed?: (frame: Frame) => void
}

/** A claimed operation: its transaction, its frame and its admitted input. */
interface ClaimedRunInput<Payload, Authorization, Result> {
  trx: TransactionClientContract
  frame: Frame
  operation: Operation<Payload, Authorization, Result>
  input: AdmittedInput<Payload, Result>
}

/**
 * Gives an error without a `cause` the given one. A frozen error, a read-only `cause` or a `cause`
 * accessor that throws keeps the host's error as it is: reading and writing both stay inside the
 * try, because the rollback that follows must never be skipped over an annotation.
 */
function attachCause(error: unknown, cause: unknown) {
  try {
    if (error instanceof Error && error.cause === undefined) error.cause = cause
  } catch {
    // Not readable or not writable: the error surfaces unannotated.
  }
}

/** PostgreSQL reports SQLSTATE 3B001; SQLite identifies the failed RELEASE in its message. */
function isMissingSavepoint(error: unknown, savepoint: string) {
  try {
    return (
      error instanceof Error &&
      'code' in error &&
      (error.code === '3B001' ||
        (error.code === 'SQLITE_ERROR' &&
          error.message === `RELEASE SAVEPOINT ${savepoint} - no such savepoint: ${savepoint}`))
    )
  } catch {
    // Unreadable error properties leave the savepoint status unknown.
    return false
  }
}

/** A claimed operation inside its savepoint, with the context shared by its callbacks. */
interface ReservationInput<Payload, Authorization, Result> extends ClaimedRunInput<
  Payload,
  Authorization,
  Result
> {
  context: OperationContext<Payload>
  table: string
  postgresRelationId?: string
}

/**
 * Executes deduplicated operations and coordinates their receipts and transaction state.
 *
 * @example
 * ```ts
 * import { requestDeduplicator } from '@kevinjohn/adonisjs-request-deduplication'
 * import db from '@adonisjs/lucid/services/db'
 *
 * requestDeduplicator.assertSupportedConnection(db.connection())
 * ```
 */
class RequestDeduplicator {
  #connections = new ConnectionWatcher()
  #frames = new OperationFrameTracker()
  #schema = new ReceiptSchema()

  /** Binds a Lucid owner to its live transaction without marking a successor's lease. */
  async #bindOpenTransaction(trx: TransactionClientContract) {
    // A completed transaction may share the connection with a waiting owner by now.
    if (trx.isCompleted) throw new E_TRANSACTION_LOST()
    const connection = await acquireBoundDriverConnection(trx)
    if (trx.isCompleted) throw new E_TRANSACTION_LOST()
    this.#connections.trackBoundConnection(trx, connection)
    if (isPostgres(trx) && !(await this.#connections.verifyPostgresTransaction(trx, connection))) {
      await this.#probeKnownFailedPostgresTransaction(trx, connection)
      throw new E_TRANSACTION_LOST()
    }
    if (this.#connections.isLost(connection, isPostgres(trx))) throw new E_TRANSACTION_LOST()
    return connection
  }

  /**
   * Let PostgreSQL report its native 25P02 for a known failed original owner. If a driver or mock
   * unexpectedly accepts the read, fail closed before any operation callback or write can run.
   */
  async #probeKnownFailedPostgresTransaction(
    trx: TransactionClientContract,
    connection: DriverConnection
  ) {
    if (!this.#connections.isKnownFailedPostgresTransaction(connection)) return
    await trx.rawQuery('SELECT 1')
    throw new E_TRANSACTION_LOST()
  }

  #assertOpenTransaction(trx: TransactionClientContract, connection: DriverConnection) {
    if (trx.isCompleted || !this.#connections.isTransactionOpen(connection, isPostgres(trx))) {
      throw new E_TRANSACTION_LOST()
    }
  }

  /**
   * Checked before each of the operation's own statements and before each authorisation callback and `work`: an
   * aborted operation stops at its next checkpoint and rolls back, and so does every operation on a
   * connection whose transaction already ended. User code already running can still
   * write, but its parent waits for it, so those writes stay inside the parent's open savepoint.
   */
  async #assertLive(frame: Frame) {
    if (frame.connection && isPostgres(frame.trx)) {
      const { connection, trx } = frame
      if (trx.isCompleted || this.#connections.isLost(connection, true)) {
        throw new E_TRANSACTION_LOST()
      }
      await this.#probeKnownFailedPostgresTransaction(trx, connection)
      if (
        !this.#connections.isTransactionOpen(connection, true) &&
        !(await this.#connections.verifyPostgresTransaction(trx, connection))
      ) {
        throw new E_TRANSACTION_LOST()
      }
    } else if (frame.connection) {
      this.#assertOpenTransaction(frame.trx, frame.connection)
    }
    if (frame.phase.kind === 'aborted') throw new E_UNAWAITED_NESTED_OPERATION()
  }

  /**
   * Checked before RELEASE: an operation whose nested operation is still open fails instead, and its
   * rollback takes the nested operation's work too.
   */
  async #assertSettled(frame: Frame) {
    await this.#assertLive(frame)
    if (!this.#frames.isInnermost(frame)) throw new E_UNAWAITED_NESTED_OPERATION()
  }

  /**
   * Rolls back a savepoint that may still be open. If SQLite already ended the transaction
   * and the savepoint is gone, preserve the original error code that retriers inspect and attach
   * the cleanup error as its cause. The watcher sees the failed cleanup statement and refuses later
   * operations on the lost transaction.
   */
  async #rollBack(frame: Frame, savepoint: string, error: unknown) {
    try {
      if (isPostgres(frame.trx)) {
        const connection = frame.connection!
        const failedScope = this.#connections.isFailedPostgresTransaction(connection)
        if (
          failedScope
            ? !this.#connections.isKnownFailedPostgresTransaction(connection)
            : !(await this.#connections.verifyPostgresTransaction(frame.trx, connection))
        ) {
          return
        }
      }
      await frame.trx.rawQuery(`ROLLBACK TO SAVEPOINT ${savepoint}`)
      this.#frames.advance(frame, 'confirmRollback')
      if (
        isPostgres(frame.trx) &&
        !(await this.#connections.verifyPostgresTransaction(frame.trx, frame.connection!))
      ) {
        return
      }
      await frame.trx.rawQuery(`RELEASE SAVEPOINT ${savepoint}`)
    } catch (cleanup) {
      attachCause(error, cleanup)
    }
  }

  async #executeInTransaction<Payload, Authorization, Result>({
    trx,
    operation,
    admitInput,
    onClaimed,
  }: TransactionRunInput<Payload, Authorization, Result>): Promise<TransactionRunResult<Result>> {
    if (!trx.isTransaction) {
      throw new InvalidArgumentsException('executeIn requires a transaction client')
    }
    this.assertSupportedConnection(trx)
    const frame = this.#frames.claim(trx)
    onClaimed?.(frame)
    try {
      const admitted = admitInput()
      // The one outcome both observers see: this call's caller and an unwinding parent, which attaches
      // it as its error's cause.
      const run = this.#frames.run(frame, async () => {
        try {
          const result = await this.#runClaimed({
            trx,
            frame,
            operation,
            input: admitted,
          })
          await this.#assertLive(frame)
          return result
        } catch (error) {
          // An enclosing operation may abort this one before it publishes its outcome.
          if (frame.phase.kind === 'aborted' && !(error instanceof E_UNAWAITED_NESTED_OPERATION)) {
            throw new E_UNAWAITED_NESTED_OPERATION({ cause: error })
          }
          throw error
        } finally {
          // Retire the frame in the same turn that publishes its success or failure.
          this.#frames.release(frame)
        }
      })
      frame.run = run
      return run
    } catch (error) {
      this.#frames.release(frame)
      throw error
    }
  }

  async #runClaimed<Payload, Authorization, Result>({
    trx,
    frame,
    operation,
    input,
  }: ClaimedRunInput<Payload, Authorization, Result>): Promise<TransactionRunResult<Result>> {
    await this.#assertLive(frame)
    this.#frames.advance(frame, 'bind')
    const connection = (frame.connection = await this.#bindOpenTransaction(trx))
    await this.#assertLive(frame)
    // A deferred transaction that reads before taking the writer lock can fail with SQLITE_BUSY_SNAPSHOT.
    const postgres = isPostgres(trx)
    const verifiedSchema = postgres ? undefined : await this.#schema.lockAndVerify(trx, connection)
    const context: OperationContext<Payload> = Object.freeze({
      actorId: input.actorId,
      scopeId: input.scopeId,
      payload: input.payload,
      trx,
    })

    // A raw savepoint, not a knex child transaction: knex starts a child of `trx` only after its
    // previous child settles, so a nested executeIn or `trx.transaction()` in `work` would hang.
    const savepoint = `drg_${randomUUID().replaceAll('-', '')}`
    await this.#assertLive(frame)
    await trx.rawQuery(`SAVEPOINT ${savepoint}`)
    this.#frames.advance(frame, 'openSavepoint')
    try {
      await this.#assertLive(frame)
      // PostgreSQL schema errors can abort a statement, so verify inside the operation savepoint.
      const postgresTable = postgres
        ? await resolvePostgresReceiptTable(trx, input.maxIdentityBytes)
        : undefined
      const table = postgresTable?.table ?? QUALIFIED_RECEIPTS_TABLE
      await this.#assertLive(frame)
      await operation.authorizeAccess(context)
      if (postgresTable) {
        await this.#assertLive(frame)
        await assertPostgresReceiptTable(trx, postgresTable.schema, postgresTable.relationId)
      }
      const outcome = await this.#reserveAndRun({
        trx,
        frame,
        operation,
        input,
        context,
        table,
        postgresRelationId: postgresTable?.relationId,
      })
      await this.#assertSettled(frame)
      this.#frames.advance(frame, 'releaseSavepoint')
      await trx.rawQuery(`RELEASE SAVEPOINT ${savepoint}`)
      this.#frames.advance(frame, 'confirmRelease')
      await this.#assertLive(frame)
      return { outcome, verifiedSchema }
    } catch (error) {
      // Before any await: from here on a new child would not be waited for, so claim() refuses it.
      const unwind = this.#frames.advance(frame, 'unwind')
      // Nested operations settle first: the rollback below then takes everything they wrote.
      const [firstChildError] = await abortChildren(this.#frames, frame)
      if (firstChildError !== undefined) attachCause(error, firstChildError)
      // A rejected RELEASE can leave the savepoint open, including in an aborted PostgreSQL transaction.
      if (
        unwind === 'unwinding_open' ||
        (unwind === 'unwinding_release_failed' &&
          !trx.isCompleted &&
          connection.inTransaction !== false &&
          !this.#connections.isLost(connection, postgres) &&
          !isMissingSavepoint(error, savepoint))
      ) {
        // The host can replace an ended PostgreSQL transaction on the same connection.
        if (!postgres || !this.#connections.isLost(connection, postgres)) {
          await this.#rollBack(frame, savepoint, error)
        }
      }
      throw error
    }
  }

  async #reserveAndRun<Payload, Authorization, Result>({
    trx,
    frame,
    operation,
    input,
    context,
    table,
    postgresRelationId,
  }: ReservationInput<Payload, Authorization, Result>): Promise<Outcome<Result>> {
    const { namespace, payloadHash, maxResultBytes } = input
    const writtenAt = new Date().toISOString()
    await this.#assertLive(frame)
    const insert = `INSERT INTO ${table}
         (id, scope_id, command_id, operation, request_key, payload_hash, state, result, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`
    const bindings = [
      randomUUID(),
      input.scopeId,
      input.requestIdentity.commandId,
      namespace,
      input.requestIdentity.requestKey,
      payloadHash,
      writtenAt,
      writtenAt,
    ]
    // The unique indexes on (operation, command_id) and (operation, request_key) arbitrate.
    const insertResult = (await trx.rawQuery(
      `${insert} ON CONFLICT DO NOTHING RETURNING id`,
      bindings
    )) as unknown[] | { rows: unknown[] }
    const insertedReceipts = Array.isArray(insertResult) ? insertResult : insertResult.rows

    if (insertedReceipts.length === 0) {
      await this.#assertLive(frame)
      const postgres = isPostgres(trx)
      const matchingReceipts = await trx
        .from(receiptTableReference(trx, table))
        .select(
          'command_id',
          'request_key',
          'payload_hash',
          'state',
          // SQLite TEXT may be UTF-16, so prefilter at twice the UTF-8 limit, then check exact bytes in JS.
          trx.raw(
            postgres
              ? `CASE WHEN octet_length(pg_catalog.convert_to(result, 'UTF8')) <= ?::bigint THEN result END AS result`
              : `CASE WHEN typeof(result) = 'text' AND length(CAST(result AS BLOB)) <= ?
                  THEN result END AS result`,
            [postgres ? maxResultBytes : 2 * maxResultBytes]
          )
        )
        .whereRaw(`operation${identityCollation(trx)} = ?`, [namespace])
        .whereRaw(
          `(command_id${identityCollation(trx)} = ? OR request_key${identityCollation(trx)} = ?)`,
          [input.requestIdentity.commandId, input.requestIdentity.requestKey]
        )
      if (matchingReceipts.length === 0) {
        if (!postgresRelationId) throw new E_RECEIPT_SCHEMA()
        // Prune may have committed between the losing insert and this lookup. A plain insert
        // re-arbitrates and lets PostgreSQL identify the conflicting index if the retry loses.
        const arbitration = `drg_${randomUUID().replaceAll('-', '')}`
        await trx.rawQuery(`SAVEPOINT ${arbitration}`)
        try {
          const retried = (await trx.rawQuery(`${insert} RETURNING id`, bindings)) as {
            rows: unknown[]
          }
          if (retried.rows.length !== 1) throw new E_RECEIPT_SCHEMA()
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== '23505') throw error
          await trx.rawQuery(`ROLLBACK TO SAVEPOINT ${arbitration}`)
          if (await isPostgresIdentityConflict(trx, postgresRelationId, error))
            throw new E_RECEIPT_RETRY()
          throw new E_RECEIPT_SCHEMA()
        }
        await trx.rawQuery(`RELEASE SAVEPOINT ${arbitration}`)
      } else {
        // Two matching rows always differ in command_id or request_key.
        const row = matchingReceipts[0]
        if (
          row.command_id !== input.requestIdentity.commandId ||
          row.request_key !== input.requestIdentity.requestKey ||
          row.payload_hash !== payloadHash
        ) {
          throw new E_DUPLICATE_REQUEST_CONFLICT()
        }
        if (readReceiptState(row.state) === 'pending') throw new E_DUPLICATE_REQUEST_IN_PROGRESS()
        await this.#assertLive(frame)
        let result = parseStoredResult<Result>(row.result, maxResultBytes)
        // Only an explicit redaction can replace the original result.
        const redaction = await input.authorizeReplay?.call(
          operation,
          context,
          JSON.parse(row.result) as Result,
          input.requestIdentity
        )
        await this.#assertLive(frame)
        if (redaction !== undefined) {
          if (
            typeof redaction !== 'object' ||
            redaction === null ||
            redaction.action !== 'redact'
          ) {
            throw new InvalidArgumentsException(
              'authorizeReplay must return a redaction or undefined'
            )
          }
          result = JSON.parse(
            serializeCanonicalJson(redaction.result, maxResultBytes, refuseResult)
          ) as Result
        }
        this.#frames.advance(frame, 'close')
        internalHooks.emitClosing()
        return { replayed: true, result }
      }
    }

    // Fresh only, in role order: parsing of the client's opaque authorisation, the transactional
    // authorisation callback, then the write.
    await this.#assertLive(frame)
    // Operation permits parser omission only when Authorization includes undefined.
    const authorization = operation.parseAuthorization?.(input.authorization) as Authorization
    await this.#assertLive(frame)
    await operation.authorizeExecute?.(context, authorization)
    await this.#assertLive(frame)
    const result = await operation.work(context, authorization)
    await this.#assertLive(frame)
    this.#frames.advance(frame, 'close')
    internalHooks.emitClosing()
    await completeReceipt(
      trx,
      {
        namespace,
        commandId: input.requestIdentity.commandId,
        serialized: serializeCanonicalJson(result, maxResultBytes, refuseResult),
      },
      table
    )
    return { replayed: false, result }
  }

  /**
   * Supports better-sqlite3 and PostgreSQL. SQLite requires a pool of one and one registered
   * writer per database file. better-sqlite3 waits for locks synchronously, so a second in-process
   * writer stalls the event loop while the transaction holding the lock cannot commit.
   *
   * The first call also starts lost-transaction detection for the connection, which covers only
   * what happens after it. Call it at boot (in a preload) for each connection, and again after the
   * connection is reopened; otherwise detection starts at the first deduplicated call.
   *
   * @example
   * ```ts
   * import { requestDeduplicator } from '@kevinjohn/adonisjs-request-deduplication'
   * import db from '@adonisjs/lucid/services/db'
   *
   * requestDeduplicator.assertSupportedConnection(db.connection())
   * ```
   */
  assertSupportedConnection(client: QueryClientContract | TransactionClientContract) {
    if (isPostgres(client)) {
      this.#connections.watch(client)
      return
    }
    if (client.dialect.name !== SQLITE_DIALECT) {
      throw new RuntimeException(
        `Connection "${client.connectionName}" uses ${client.dialect.name}; request deduplication requires better-sqlite3 or postgres`
      )
    }
    const config = (
      client.getWriteClient() as unknown as {
        client: { config: { pool?: { max?: number }; connection?: { filename?: string } } }
      }
    ).client.config
    const maximumConnectionCount = config.pool?.max ?? 1
    if (maximumConnectionCount !== 1) {
      throw new RuntimeException(
        `SQLite connection "${client.connectionName}" allows ${maximumConnectionCount} pooled connections; guarded commands require pool.max = 1`
      )
    }
    this.#connections.watch(client)
    // As better-sqlite3 reads it (lib/database.js): trimmed, and empty or :memory: is anonymous.
    const filename = (config.connection?.filename ?? '').trim()
    // Every anonymous connection is its own database.
    if (filename === '' || filename === ':memory:') return
    const file = resolveDatabasePath(filename)
    // Query and transaction clients share the dialect, which holds the query client and its connection.
    const connection = (client.dialect as unknown as { client: { connection: LucidConnection } })
      .client.connection
    writerTracker.register(file, connection)
  }

  /**
   * Runs one operation inside a transaction the host owns (for example Account Kit `withCurrent`).
   * Validates the replay policy, identity, payload snapshot and receipt schema before authorizeAccess.
   * Then reserves the receipt and applies the replay policy or runs parseAuthorization,
   * authorizeExecute, work and completion. Callbacks and receipt writes share a savepoint, so a
   * failed result validation rolls back the work even if the host catches the error and commits.
   * Reuses committed schema verification when SQLite's schema cookie matches. A host transaction
   * can roll back a schema change and reuse its cookie, so this call never promotes a new cookie.
   * Await it before issuing any other query on `trx`.
   *
   * @example
   * ```ts
   * const outcome = await requestDeduplicator.executeIn(trx, createNote, input, {
   *   maxResultBytes: 16_384,
   * })
   * ```
   */
  executeIn<Payload, Authorization, Result>(
    trx: TransactionClientContract,
    operation: Operation<Payload, Authorization, Result>,
    input: ExecuteInput<Payload>,
    limits: ReceiptLimits = {}
  ): Promise<Outcome<Result>> {
    let claimed: Frame | undefined
    const run = this.#executeInTransaction({
      trx,
      operation,
      admitInput: () => snapshotInput(input, operation, limits, isPostgres(trx)),
      onClaimed: (frame) => {
        claimed = frame
      },
    }).then(({ outcome }) => outcome)
    // The claim is synchronous. A nested operation's parent observes this promise only when it
    // reports the operation as its own failure's cause; awaiting callers see the same rejection.
    if (claimed?.parent) claimed.returned = run
    return run
  }

  /**
   * Managed owner: opens and commits its own transaction, once. It does not retry. Do not call it
   * inside another transaction owner, and do not wrap it in a retrier. The replay policy,
   * identity and payload limits are checked before opening the transaction.
   *
   * It refuses any transaction client, including the one `db.connection()` returns under Lucid's
   * global test transaction (`testUtils.db().wrapInGlobalTransaction()`). In such a test, call
   * `executeIn` inside the transaction the test owns, or isolate with `truncate()` or `migrate()`
   * to exercise `execute` itself.
   *
   * @example
   * ```ts
   * const outcome = await requestDeduplicator.execute(db.connection(), createNote, input, {
   *   maxPayloadBytes: 16_384,
   * })
   * ```
   */
  async execute<Payload, Authorization, Result>(
    client: QueryClientContract,
    operation: Operation<Payload, Authorization, Result>,
    input: ExecuteInput<Payload>,
    limits: ReceiptLimits = {}
  ): Promise<Outcome<Result>> {
    if (client.isTransaction) {
      throw new InvalidArgumentsException(
        "execute owns its transaction; inside a host transaction, including Lucid's global test transaction, use executeIn"
      )
    }
    this.assertSupportedConnection(client)
    const admitted = snapshotInput(input, operation, limits, isPostgres(client))
    const { outcome, verifiedSchema } = await client.transaction((trx) =>
      this.#executeInTransaction({
        trx,
        operation,
        admitInput: () => admitted,
      })
    )
    if (verifiedSchema) this.#schema.rememberCommitted(verifiedSchema)
    return outcome
  }

  /**
   * Deletes completed receipts last updated strictly before `olderThan` and returns how many it
   * deleted. PostgreSQL deletes up to 1,000 receipts per batch. SQLite selects up to 1,000 IDs per
   * batch and can delete more rows when eligible IDs repeat or are `NULL`. Each batch commits and
   * pauses before starting the next one. When a later batch fails, earlier batches stay deleted.
   * Call it again to delete the rest. The same identity can run again after pruning, so keep
   * receipts for at least as long as clients may retry.
   *
   * It refuses any transaction client, including the one `db.connection()` returns under Lucid's
   * global test transaction. Isolate tests that call it with `truncate()` or `migrate()` instead.
   *
   * @example
   * ```ts
   * import { requestDeduplicator } from '@kevinjohn/adonisjs-request-deduplication'
   * import db from '@adonisjs/lucid/services/db'
   *
   * const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
   * await requestDeduplicator.pruneReceipts(db.connection(), { olderThan: sevenDaysAgo })
   * ```
   */
  async pruneReceipts(client: QueryClientContract, options: PruneOptions): Promise<number> {
    if (client.isTransaction) {
      throw new InvalidArgumentsException(
        "pruneReceipts owns its transactions and cannot run inside a host transaction, including Lucid's global test transaction"
      )
    }
    this.assertSupportedConnection(client)
    // Throws for an invalid Date, before any query.
    const cutoff = options.olderThan.toISOString()
    const extendedYear = cutoff.startsWith('+')
    const selectEligible = (
      trx: TransactionClientContract,
      query: DatabaseQueryBuilderContract
    ) => {
      if (isPostgres(trx)) void query.whereRaw(`${postgresExactText('state')} = 'completed'`)
      else void query.where('state', 'completed')
      // Stored timestamps have four-digit years. A year above 9999 is written "+YYYYYY", which sorts
      // before them as text, yet every stored receipt is older. (A year before 0 sorts first and
      // deletes nothing, which is also right.)
      if (!extendedYear) void query.where('updated_at', '<', cutoff)
      return query
    }
    let total = 0
    let previousBatchStalled = false
    for (;;) {
      const batch = await this.#withLockedReceipts(client, async (trx, table) => {
        if (isPostgres(trx)) {
          const cutoffPredicate = extendedYear ? '' : ' AND updated_at < ?'
          const bindings = extendedYear ? [PRUNE_BATCH_SIZE] : [cutoff, PRUNE_BATCH_SIZE]
          const result = (await trx.rawQuery(
            `WITH batch AS (
               SELECT tableoid, ctid FROM ${table}
               WHERE ${postgresExactText('state')} = 'completed'${cutoffPredicate}
               ORDER BY updated_at, id
               LIMIT ? FOR UPDATE
             )
             DELETE FROM ${table} AS receipts
             USING batch
             WHERE receipts.tableoid = batch.tableoid AND receipts.ctid = batch.ctid
             RETURNING receipts.id`,
            bindings
          )) as { rows: unknown[] }
          const deleted = result.rows.length
          if (deleted === PRUNE_BATCH_SIZE) return { deleted, exhausted: false }
          const remaining = await selectEligible(
            trx,
            trx.from(receiptTableReference(trx, table)).select('id')
          ).first()
          return { deleted, exhausted: !remaining }
        }
        // The schema check does not require a unique id, so the outer delete repeats the filter.
        // SQLite allows a NULL id under a text primary key, and `IN` never matches NULL, so the
        // delete takes NULL-id rows directly. Otherwise each one would shorten a full batch and end
        // the run with eligible rows left.
        const selected = selectEligible(
          trx,
          trx.from(receiptTableReference(trx, table)).select('id')
        ).limit(PRUNE_BATCH_SIZE)
        const deleted = Number(
          await selectEligible(trx, trx.from(receiptTableReference(trx, table)))
            .where((query) => void query.whereIn('id', selected).orWhereNull('id'))
            .delete()
        )
        return { deleted, exhausted: deleted < PRUNE_BATCH_SIZE }
      })
      total += batch.deleted
      if (batch.exhausted) return total
      if (batch.deleted === 0 && previousBatchStalled) {
        throw new E_RECEIPT_SCHEMA('PostgreSQL pruning could not delete eligible receipts')
      }
      previousBatchStalled = batch.deleted === 0
      await pause(PRUNE_PAUSE_MS)
    }
  }

  /**
   * Removes one confirmed orphaned pending receipt by its stored row ID and returns whether it
   * was removed. Owns its transaction and verifies the qualified receipt table.
   *
   * Before calling, quiesce the affected operation and verify that running it again is safe.
   * A pending receipt can survive an early host commit alongside application writes.
   *
   * It refuses any transaction client, including the one `db.connection()` returns under Lucid's
   * global test transaction. Isolate tests that call it with `truncate()` or `migrate()` instead.
   *
   * @example
   * ```ts
   * import { requestDeduplicator } from '@kevinjohn/adonisjs-request-deduplication'
   * import db from '@adonisjs/lucid/services/db'
   *
   * const confirmedOrphanId = 'c0d0a4af-6515-49ac-8bd6-a9d31524658b'
   * await requestDeduplicator.recoverPendingReceipt(db.connection(), confirmedOrphanId)
   * ```
   */
  async recoverPendingReceipt(client: QueryClientContract, receiptId: string): Promise<boolean> {
    if (client.isTransaction) {
      throw new InvalidArgumentsException(
        "recoverPendingReceipt owns its transaction and cannot run inside a host transaction, including Lucid's global test transaction"
      )
    }
    this.assertSupportedConnection(client)
    return this.#withLockedReceipts(client, async (trx, table) => {
      const postgres = isPostgres(trx)
      const id = postgres ? postgresExactText('id') : 'id COLLATE BINARY'
      const state = postgres ? postgresExactText('state') : 'state COLLATE BINARY'
      const deleted = await trx
        .from(receiptTableReference(trx, table))
        .whereRaw(`${id} = ?`, [receiptId])
        .whereRaw(`${state} = 'pending'`)
        .whereNull('result')
        .delete()
      const count = Number(deleted)
      if (count > 1) {
        throw new E_RECEIPT_SCHEMA('Multiple eligible pending receipts share the recovery ID')
      }
      return count === 1
    })
  }

  #withLockedReceipts<Result>(
    client: QueryClientContract,
    mutate: (trx: TransactionClientContract, table: string) => Promise<Result>
  ): Promise<Result> {
    return client.transaction(async (trx) => {
      const connection = await this.#bindOpenTransaction(trx)
      let table = QUALIFIED_RECEIPTS_TABLE
      if (isPostgres(trx)) {
        const postgresTable = await resolvePostgresReceiptTable(trx)
        table = postgresTable.table
      } else {
        await this.#schema.lockAndVerify(trx, connection)
      }
      this.#assertOpenTransaction(trx, connection)
      const result = await mutate(trx, table)
      this.#assertOpenTransaction(trx, connection)
      return result
    })
  }
}

/** The public operations for reserving, replaying and maintaining request receipts. @namespace */
export const requestDeduplicator = new RequestDeduplicator()
