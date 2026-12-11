import type { TransactionClientContract } from '@adonisjs/lucid/types/database'

/** The paired identity a client sends with one operation; preserve both values on retries. */
export interface RequestIdentity {
  commandId: string
  requestKey: string
}

/** What the authorisation callbacks and `work` receive. Use only `trx` for database access. */
export interface OperationContext<Payload> {
  actorId: string
  scopeId: string
  /** Frozen JSON snapshot used to compute the receipt hash. */
  readonly payload: Payload
  trx: TransactionClientContract
}

interface OperationCallbacks<Payload, Authorization, Result> {
  /** Host-chosen stable operation namespace for request keys, combined with the actor id. */
  name: string
  /** Runs after input and receipt schema validation, before reservation. Throw to deny. */
  authorizeAccess(context: OperationContext<Payload>): Promise<void> | void
  /** Transactional authorisation on fresh reservations only, after parsing. Omitted means allow. */
  authorizeExecute?(
    context: OperationContext<Payload>,
    authorization: Authorization
  ): Promise<void> | void
  /** The write, on fresh reservations only. Its JSON result is stored and replayed. */
  work(context: OperationContext<Payload>, authorization: Authorization): Promise<Result> | Result
}

/**
 * A replacement for this replay's result. It must satisfy the operation's JSON result contract.
 *
 * @example
 * ```ts
 * const redaction: ReplayRedaction<{ id: string; label: string | null }> = {
 *   action: 'redact',
 *   result: { id: 'item-1', label: null },
 * }
 * ```
 */
export interface ReplayRedaction<Result> {
  action: 'redact'
  result: Result
}

type ReplayPolicy<Payload, Result> =
  | {
      /**
       * Runs on each matching replay with a copy of the stored result and the matched identity.
       * Return nothing to allow the original result, return a redaction, or throw to deny.
       */
      authorizeReplay(
        context: OperationContext<Payload>,
        result: Result,
        requestIdentity: Readonly<RequestIdentity>
      ): Promise<void | ReplayRedaction<Result>> | void | ReplayRedaction<Result>
      replayVisibility?: never
    }
  | {
      /** Attest that current access authorisation covers every field of the stored result. */
      replayVisibility: 'covered-by-access'
      authorizeReplay?: never
    }

/**
 * One deduplicated operation. The authorisation callbacks (`authorizeAccess`, `authorizeReplay`,
 * `authorizeExecute`) and the write (`work`) run in the transaction; they must be database-only
 * and safe to rerun: a transaction owner may roll back and call them again. `parseAuthorization`
 * runs synchronously on fresh reservations only, gets no transaction, and turns the client's opaque
 * authorisation into the value `authorizeExecute` and `work` receive. It may be omitted when
 * Authorization includes undefined.
 *
 * Choose exactly one replay policy. Use `replayVisibility: 'covered-by-access'` when
 * `authorizeAccess` covers the entire result, or define `authorizeReplay` to check finer visibility.
 *
 * @example
 * ```ts
 * const operation: Operation<{ id: string }, undefined, { id: string; label: string | null }> = {
 *   name: 'items.rename',
 *   authorizeAccess: checkItemAccess,
 *   authorizeReplay: async (context, result) => {
 *     if (!(await canReadLabel(context))) {
 *       return { action: 'redact', result: { ...result, label: null } }
 *     }
 *   },
 *   work: renameItem,
 * }
 * ```
 */
export type Operation<Payload, Authorization, Result> = OperationCallbacks<
  Payload,
  Authorization,
  Result
> &
  ReplayPolicy<Payload, Result> &
  (undefined extends Authorization
    ? {
        /** Optionally parse opaque client authorisation on a fresh reservation. */
        parseAuthorization?(raw: unknown): Authorization
      }
    : {
        /** Parse opaque client authorisation on a fresh reservation. */
        parseAuthorization(raw: unknown): Authorization
      })

/**
 * The input to `execute` (owns its transaction) or `executeIn` (host transaction).
 * SQLite uses better-sqlite3 and PostgreSQL uses `pg`. The host derives actor and scope from current access,
 * validates the payload, and chooses the operation namespace; the client supplies the paired
 * identity and optional opaque authorisation. Keep payload and identity stable across retries.
 */
export interface ExecuteInput<Payload> {
  /** Actor established by the host's authentication, not trusted from the request body. */
  actorId: string
  /** Scope established by host authorisation. */
  scopeId: string
  /** Validated JSON operation payload, snapshotted at dispatch. */
  payload: Payload
  /** Client-supplied paired identity. Stored field and member names are retained for compatibility. */
  requestIdentity: RequestIdentity
  /** Opaque. Passed to `parseAuthorization` only when this request wins a fresh reservation. */
  authorization?: unknown
}

/** Host-selected byte limits passed separately from untrusted execution input. */
export interface ReceiptLimits {
  /**
   * Per persisted identity field, including the encoded operation and actor tuple. Default 1024.
   * A client `commandId` or `requestKey` over it is `E_INVALID_COMMAND_VALUE` (400); a host
   * `actorId`, `scopeId`, operation name or tuple over it is `InvalidArgumentsException` (500).
   */
  maxIdentityBytes?: number
  /** Maximum UTF-8 bytes in the canonical JSON payload. Default 65536. */
  maxPayloadBytes?: number
  /** Maximum UTF-8 bytes in a fresh result, stored result, or replay redaction. Default 65536. */
  maxResultBytes?: number
}

/**
 * A fresh outcome contains the value `work` returned. A replay contains the stored JSON result
 * or the replacement selected by `authorizeReplay`. Each result must be plain JSON data
 * (otherwise E_INVALID_COMMAND_RESULT is thrown). JSON replay represents -0 as 0.
 */
export interface Outcome<Result> {
  replayed: boolean
  result: Result
}

/** Lifecycle states stored in the receipt table. */
export type ReceiptState = 'pending' | 'completed'

/** Retention boundary for completed receipts in a supported database. */
export interface PruneOptions {
  /** Delete completed receipts last updated before this instant. */
  olderThan: Date
}
