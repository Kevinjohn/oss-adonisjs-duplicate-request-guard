# US-GUARD-01 — Run a deduplicated operation once

As an operation caller, I want to reuse the same operation identity on retries so that I can recover the result allowed by current permissions without applying the change twice.

**Status:** Current
**Access:** The host supplies a supported better-sqlite3 or PostgreSQL connection and receipt schema, authenticates the actor, establishes the scope, and authorises access. The operation name and actor define the receipt namespace. Replay requires a matching operation identity, scope and payload, plus current access and the operation’s replay policy.
**Entry:** Host action calls `requestDeduplicator.execute(client, operation, input)`; client supplies the operation identity as `commandId` and `requestKey`.
**Documentation:** [README use and contracts](../README.md#usage)
**Source:** [`execute` and reservation pipeline](../src/receipts.ts)
**Coverage:** [`tests/execute.spec.ts`](../tests/execute.spec.ts), [`tests/values.spec.ts`](../tests/values.spec.ts)

## Acceptance criteria

| Input                                                     | API parameter                | Required/default/conditions                                                                                                                                                                          |
| --------------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actorId`, `scopeId`                                      | String-typed identity values | Required by `ExecuteInput`; host derives identity and scope from trusted authentication and authorisation. No additional nonempty-string runtime check is promised.                                  |
| `requestIdentity.commandId`, `requestIdentity.requestKey` | Operation identity           | Both values are required and must be well-formed Unicode strings. Preserve the command ID and request key together on retries. The operation name and actor define the receipt namespace.            |
| `payload`                                                 | Operation payload            | Required JSON value; scope and payload are hashed together. Objects must be plain. Arrays and finite numbers are allowed within the [canonical JSON depth limit](REFERENCE.md#canonical-json-depth). |
| `authorization`                                           | Opaque optional input        | Parsed only for fresh reservations when `parseAuthorization` exists; omitted parser supplies `undefined`. A non-optional `Authorization` type requires a parser in the public `Operation` type.      |
| `limits`                                                  | Optional fourth argument     | `ReceiptLimits` sets the [UTF-8 byte bounds](../README.md#receipt-limits). The defaults are 1,024 bytes per identity field and 65,536 bytes each for payload and result.                             |

- The package validates the replay policy and identity and takes a frozen canonical JSON payload snapshot before acquiring receipt-table locks. `authorizeAccess` runs before reservation, after verifying the required receipt indexes, opening the savepoint and checking that the operation is still live.
- The package uses the same canonical hash as earlier releases. Requests and saved results still have to fall within the configured byte limits.
- `Operation` requires `name`, `authorizeAccess`, `work`, and one [replay policy](../README.md#replay-visibility). Omitting `authorizeExecute` allows fresh execution after access authorisation and parsing. Use only the provided `trx` for database changes.
- A fresh reservation calls `parseAuthorization(raw)` when present, then `authorizeExecute(context, authorization)` when present, then `work(context, authorization)`. Context contains `actorId`, `scopeId`, the frozen `payload` snapshot and `trx`. The parser receives only `raw`. The package stores a plain JSON result within the depth and byte limits in the same transaction. On success, `execute` returns the original value with `replayed: false` after the managed transaction commits. `execute` opens one transaction and does not retry automatically.
- A missing or incompatible receipt schema can raise `E_RECEIPT_SCHEMA` during pre-access verification. Reservation also raises it when an unrelated unique index blocks the insert. On PostgreSQL, if pruning removes an identity match between the insert and lookup, the guard tries to reserve again. If another reservation wins, callers may receive `E_RECEIPT_RETRY` and retry with the same identity. See [US-GUARD-04](US-GUARD-04-operate-receipts.md) for corrective migration guidance.
- Within the receipt namespace, reusing a command ID or request key finds an existing receipt. A mismatch in either value, scope, or payload reports a conflict.
- A matching completed receipt must contain readable JSON within the result byte limit and pass the [replay policy](US-GUARD-03-authorize-replay.md) before returning the original or redacted result with `replayed: true`. A matching pending receipt reports that the operation is in progress, including an awaited `executeIn` call from a callback after its parent reserved that identity. For a durable orphan, see [US-GUARD-07](US-GUARD-07-recover-pending-receipt.md). An unknown stored state raises `E_RECEIPT_CORRUPT` through the `errors` namespace.
- A failure while the savepoint is open causes the guard to attempt savepoint rollback and Lucid to attempt managed rollback. If release succeeds but the following liveness check fails, the guard does not roll back the released savepoint; the managed owner still attempts rollback. Savepoint cleanup can fail, including when the transaction already ended. On PostgreSQL an observed replacement transaction does not receive cleanup statements for the old owner. An ended transaction must be abandoned ([US-GUARD-06](US-GUARD-06-recover-transaction.md)).
- Non-JSON values (including cycles, dates, non-finite numbers, symbols and class instances) are refused; `-0` replays as `0`.

- Preserve the operation identity on retries. Property order does not change the payload hash. Changing the scope or a JSON value while reusing the operation identity conflicts within the same receipt namespace. An invalid client identity (`commandId`, `requestKey`) or payload raises `E_INVALID_COMMAND_VALUE`. An invalid host `actorId`, `scopeId`, operation name, replay policy or limits raise `InvalidArgumentsException`. An invalid work result raises `E_INVALID_COMMAND_RESULT` and triggers rollback attempts. Completion requires exactly one pending receipt in the namespace for the command ID, or it raises `E_RECEIPT_NOT_PENDING`. See [identity cases](../tests/identity.spec.ts) and [JSON value cases](../tests/values.spec.ts).

## User flow

```mermaid
flowchart TD
    A["Caller supplies identity and payload; host establishes actor and scope"] --> B{"Client and input accepted?"}
    B -->|No| X["Report refusal"]
    B -->|Yes| C["Start managed transaction; prepare receipt storage and savepoint"]
    C -->|Setup fails| X
    C -->|Ready| D{"Current access allowed and transaction live?"}
    D -->|No| E["Reject; attempt savepoint cleanup and managed rollback"]
    D -->|Yes| F{"Receipt reservation"}
    F -->|Fresh| G["Parse authorisation, check execute permission, and run work"]
    G -->|Denied, failed, or invalid result| E
    G -->|Valid result| H["Complete receipt; prepare fresh outcome"]
    H -->|Completion fails| E
    F -->|Completed match| I["Check stored result and replay policy"]
    I -->|Denied or invalid| E
    I -->|Allowed| J["Prepare original or redacted replay outcome"]
    F -->|Conflict / pending / corrupt / error| E
    H --> K{"Settlement and savepoint release succeed?"}
    J --> K
    K -->|No| E
    K -->|Yes| L{"Still live and managed commit succeeds?"}
    L -->|No| M["Reject; managed rollback attempted; released savepoint is not rolled back"]
    L -->|Yes| N["Return committed fresh or replay outcome"]
```

## Code flow

Scope: managed package operation path; caller authentication and response presentation remain host-owned, and callbacks must be database-only. The [host transaction path](US-GUARD-02-compose-transaction.md#code-flow) instead returns a provisional outcome before the host commits or rolls back. The [replay flow](US-GUARD-03-authorize-replay.md#code-flow) traces its policy and result branches.

```mermaid
flowchart TD
    A["execute(client, operation, input, limits?)"] --> B["assertSupportedConnection and snapshotInput"]
    B -->|Invalid client or input| X["Reject before transaction"]
    B -->|Accepted| C["client.transaction calls #executeInTransaction"]
    C -->|Start fails| X2["Propagate transaction startup error"]
    C -->|Started| D["Claim frame, then #runClaimed binds, verifies schema and opens savepoint"]
    D -->|Admission or setup failure| R["Release claimed frame if any; managed rollback attempted"]
    D -->|Ready| E["#assertLive and authorizeAccess; recheck PostgreSQL table binding"]
    E -->|Failure| Y["Abort and await children; clean up if savepoint may remain open; release frame"]
    E -->|Allowed| F{"#reserveAndRun reservation"}
    F -->|Fresh| G["Optional parseAuthorization and authorizeExecute; work and completeReceipt"]
    G -->|Failure, invalid result or completion does not update exactly one row| Y
    G -->|Completed| H["Prepare replayed=false outcome"]
    F -->|Matching completed| I["Validate stored result and apply replay policy (US-GUARD-03)"]
    I -->|Denied or invalid| Y
    I -->|Allowed| J["Prepare replayed=true outcome"]
    F -->|Conflict / pending / corrupt / error| Y
    H --> K["#assertSettled then release savepoint"]
    J --> K
    K -->|Failure| Y
    K -->|Released| L["Confirm release and #assertLive"]
    L -->|Lost| R
    L -->|Live| K2["#executeInTransaction checks liveness again before retiring the frame"]
    K2 -->|Lost| R
    K2 -->|Live| M["Release frame and return outcome to Lucid for commit"]
    M -->|Commit fails| R
    M -->|Committed| N["rememberCommitted; return outcome"]
    Y --> R
```

**Code references:** [API](../index.ts), [execution](../src/receipts.ts), [SQLite receipt schema checks](../src/receipt_schema.ts), [PostgreSQL receipt schema checks](../src/postgres_receipt_schema.ts), [replay flow](US-GUARD-03-authorize-replay.md#code-flow), [Operation and ReceiptLimits](../src/types.ts).
