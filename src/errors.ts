import { Exception } from '@adonisjs/core/exceptions'
import type { HttpContext } from '@adonisjs/core/http'

/** The slice of `@adonisjs/i18n`'s translator the error handler uses. */
interface Translator {
  t(key: string, data: Record<string, unknown>, fallback: string): string
}

/** Shared HTTP response for the refusals a client can act on. */
class CommandRefusedException extends Exception {
  /**
   * Sends the exception's status, `Cache-Control: no-store` and `{ errors: [{ code, message }] }`.
   * The message is `ctx.i18n.t('errors.<code>', {}, <English>)` when `ctx.i18n` exists.
   */
  async handle(error: this, ctx: HttpContext): Promise<void> {
    const i18n = (ctx as { i18n?: Translator }).i18n
    const message = i18n ? i18n.t(`errors.${error.code}`, {}, error.message) : error.message
    ctx.response
      .status(error.status)
      .header('Cache-Control', 'no-store')
      .type('json')
      .json({ errors: [{ code: error.code, message }] })
  }
}

/**
 * The command id or request key was already used in this actor's operation with a different
 * pairing, scope or payload. Another actor or operation is a separate namespace and never conflicts.
 */
export class DuplicateRequestConflictException extends CommandRefusedException {
  static code = 'E_DUPLICATE_REQUEST_CONFLICT'
  static status = 409
  static message = 'Command identity already used'

  constructor() {
    super()
  }
}

/**
 * The receipt is still pending. The fresh path runs under a savepoint that is rolled back on any
 * failure, so this is reached in two ways: by re-entering the same operation (same identity and
 * payload) from inside its own `work` or authorisation callbacks, or by a pending receipt that a
 * host commit kept, for example a host that committed its transaction before the operation
 * finished. Such an orphaned receipt answers 409 until `requestDeduplicator.recoverPendingReceipt`
 * removes it.
 */
export class DuplicateRequestInProgressException extends CommandRefusedException {
  static code = 'E_DUPLICATE_REQUEST_IN_PROGRESS'
  static status = 409
  static message = 'A matching command is still pending'

  constructor() {
    super()
  }
}

const PLAIN_JSON =
  'plain JSON data (plain objects, arrays, strings, finite numbers, booleans, null)'

/**
 * The client's payload is not plain JSON data within the size limit, or its `commandId` or
 * `requestKey` is not well-formed text within `maxIdentityBytes`. A host-supplied `actorId`,
 * `scopeId` or operation name that fails the same checks throws `InvalidArgumentsException` (500).
 */
export class InvalidCommandValueException extends CommandRefusedException {
  static code = 'E_INVALID_COMMAND_VALUE'
  static status = 400
  constructor(message = `Command payload must be ${PLAIN_JSON}`) {
    super(message)
  }
}

/** A fresh, stored or redacted result failed validation. */
export class InvalidCommandResultException extends Exception {
  static code = 'E_INVALID_COMMAND_RESULT'
  static status = 500
  static message = `Command result must be ${PLAIN_JSON} within the configured size limit`

  constructor() {
    super()
  }
}

/**
 * Another operation is open on the transaction or a client nested in it, and the caller is not
 * inside it: a sibling (for example `Promise.all` on one trx), a call that lost its async context,
 * or a call from an operation that already returned. Await each `executeIn` before the next.
 */
export class ConcurrentOperationException extends Exception {
  static code = 'E_CONCURRENT_OPERATION'
  static status = 500
  static message =
    'Another deduplicated operation is open on this transaction; await it before starting the next one'

  constructor() {
    super()
  }
}

/** An internal operation frame received an event outside its savepoint lifecycle. */
export class InvalidOperationFrameTransitionException extends Exception {
  static code = 'E_INVALID_OPERATION_FRAME_TRANSITION'
  static status = 500
  static message = 'Invalid operation frame transition'

  constructor() {
    super()
  }
}

/**
 * An operation reached completion while a nested operation it started was still open, or an
 * enclosing operation rolled back over this one. Nothing from either operation is kept.
 */
export class UnawaitedNestedOperationException extends Exception {
  static code = 'E_UNAWAITED_NESTED_OPERATION'
  static status = 500
  static message =
    'A nested deduplicated operation was not awaited; both operations were rolled back'

  constructor(options?: { cause?: unknown }) {
    super(undefined, { cause: options?.cause })
  }
}

/** The receipts table does not match the published migration (for example an older stub). */
export class ReceiptSchemaException extends Exception {
  static code = 'E_RECEIPT_SCHEMA'
  static status = 500
  static message =
    'The request_receipts table does not match the current migration; write a migration that brings it in line with the current stub (configure never rewrites an existing migration)'

  constructor(message?: string) {
    super(message)
  }
}

/** Receipt arbitration lost its matching row to concurrent maintenance or a new reservation. */
export class ReceiptRetryException extends CommandRefusedException {
  static code = 'E_RECEIPT_RETRY'
  static status = 409
  static message = 'Receipt changed during reservation; retry the command with the same identity'

  constructor(message?: string, options?: { cause?: unknown }) {
    super(message, { cause: options?.cause })
  }
}

/** Retry the same request identity after PostgreSQL receipt arbitration cannot settle. */
export const E_RECEIPT_RETRY = ReceiptRetryException

/** A persisted receipt contains an unknown lifecycle state. */
export class ReceiptCorruptException extends Exception {
  static code = 'E_RECEIPT_CORRUPT'
  static status = 500
  static message = 'Request receipt has an invalid state'

  constructor() {
    super()
  }
}

/** Completion found no pending receipt for the operation. */
export class ReceiptNotPendingException extends Exception {
  static code = 'E_RECEIPT_NOT_PENDING'
  static status = 500
  static message = 'Command could not be completed'

  constructor() {
    super()
  }
}

/**
 * The host transaction ended or was replaced underneath its Lucid client. Statements on that
 * client may now run outside the intended transaction, so deduplicated operations refuse it:
 * roll the transaction back and start a new one.
 *
 * Only an ending observed after the connection was first checked is detected: by
 * `assertSupportedConnection`, or by the first deduplicated call. Check each connection at boot,
 * and again after it is reopened.
 */
export class TransactionLostException extends Exception {
  static code = 'E_TRANSACTION_LOST'
  static status = 500
  static message =
    'The host transaction ended or changed; roll it back and run the command in a new one'

  constructor() {
    super()
  }
}

/** Alias of the same exception constructor; codes, status and messages remain stable. */
export const E_DUPLICATE_REQUEST_CONFLICT = DuplicateRequestConflictException
/** Alias for the HTTP 409 exception when the operation already has a pending receipt. */
export const E_DUPLICATE_REQUEST_IN_PROGRESS = DuplicateRequestInProgressException
/** Alias for the HTTP 400 exception for invalid operation identity or value. */
export const E_INVALID_COMMAND_VALUE = InvalidCommandValueException
/** Alias for the HTTP 500 exception for invalid operation result. */
export const E_INVALID_COMMAND_RESULT = InvalidCommandResultException
/** Alias for the corrupt receipt exception. */
export const E_RECEIPT_CORRUPT = ReceiptCorruptException
/** Alias for the receipt completion exception. */
export const E_RECEIPT_NOT_PENDING = ReceiptNotPendingException
/** Alias for the incompatible receipt schema exception. */
export const E_RECEIPT_SCHEMA = ReceiptSchemaException
/** Alias for the concurrent operations on one transaction exception. */
export const E_CONCURRENT_OPERATION = ConcurrentOperationException
/** Alias for the exception raised when an internal operation frame cannot advance. */
export const E_INVALID_OPERATION_FRAME_TRANSITION = InvalidOperationFrameTransitionException
/** Alias for the unawaited nested operation exception. */
export const E_UNAWAITED_NESTED_OPERATION = UnawaitedNestedOperationException
/** Alias for the lost transaction exception. */
export const E_TRANSACTION_LOST = TransactionLostException
