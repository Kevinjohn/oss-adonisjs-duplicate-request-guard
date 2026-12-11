# US-GUARD-03 — Reauthorise access before replaying a result

As an operation caller, I want current access checked before a saved result is returned so that a retry does not disclose data after permissions change.

**Status:** Current
**Access:** The host authenticates the actor and establishes the scope. `authorizeAccess` runs on both fresh and replay paths after input validation and savepoint creation. The operation must declare `replayVisibility: 'covered-by-access'` or `authorizeReplay`.
**Entry:** Host code calls `requestDeduplicator.execute` or `requestDeduplicator.executeIn` with the original operation namespace and paired identity.
**Documentation:** [Replay visibility](../README.md#replay-visibility) and the [operation contract](../docs/reference/operation-contract.md#check-replay-visibility-separately)
**Source:** [`snapshotInput`, `#runClaimed` and `#reserveAndRun`](../src/receipts.ts)
**Coverage:** [`replay_visibility.spec.ts`](../tests/replay_visibility.spec.ts), [`optional_authorization_callbacks.spec.ts`](../tests/optional_authorization_callbacks.spec.ts), [`identity.spec.ts`](../tests/identity.spec.ts), [`postgres.spec.ts`](../tests/postgres.spec.ts)

## Acceptance criteria

- Both entry points require exactly one replay policy. Use `replayVisibility: 'covered-by-access'` only when `authorizeAccess` covers every field of the result; otherwise define `authorizeReplay`. Neither, both or an invalid policy raises `InvalidArgumentsException` before `authorizeAccess` runs.
- After input checks, `authorizeAccess(context)` runs before reservation for fresh and replay calls. Denial prevents receipt lookup and the guard attempts to roll back callback writes in the savepoint while it still owns the live transaction. SQLite checks the schema before opening the savepoint. PostgreSQL resolves, locks and verifies its receipt table inside the savepoint before calling `authorizeAccess`, then rechecks relation identity and inheritance.
- Replay requires a completed receipt in the operation/actor namespace whose paired identity, scope and payload hash match. A conflicting identity raises `E_DUPLICATE_REQUEST_CONFLICT`; a pending receipt raises `E_DUPLICATE_REQUEST_IN_PROGRESS`; an unknown stored state raises `E_RECEIPT_CORRUPT`. If reservation skips its insert but finds no matching scoped receipt, SQLite reports `E_RECEIPT_SCHEMA`; PostgreSQL retries arbitration and can report `E_RECEIPT_RETRY` if a competing identity wins. See [receipt operations](US-GUARD-04-operate-receipts.md).
- Before replay policy runs, the stored result must be readable JSON within `maxResultBytes`. Missing, malformed or oversized stored JSON raises `E_INVALID_COMMAND_RESULT` and leaves the receipt for a later retry. Under `covered-by-access`, the original result is selected. With `authorizeReplay`, the callback receives the transaction context, a separate parsed copy of the stored result and the matched `{ commandId, requestKey }`; it may return `undefined` to allow the original, return `{ action: 'redact', result }` to replace only this response, or throw to deny.
- A callback return other than `undefined` or a redaction shape raises `InvalidArgumentsException`. The replacement must match the TypeScript `Result` type. At runtime, invalid plain JSON data or excess size raises `E_INVALID_COMMAND_RESULT`. Callback edits to the supplied result copy leave the receipt unchanged. `parseAuthorization`, `authorizeExecute`, `work` and opaque fresh authorisation belong to the fresh path.
- Success returns `{ replayed: true, result }` after settlement and savepoint release. Managed `execute` commits before returning; `executeIn` returns a provisional outcome for the host to commit or roll back. After confirmed savepoint release, a liveness failure still rejects and outer cleanup belongs to Lucid or the host.

## User flow

```mermaid
flowchart TD
    A["Caller retries with the original paired identity"] --> B["Host validates current access before looking up the receipt"]
    B -->|Denied or setup fails| X["Host receives an error; no saved result is returned"]
    B -->|Allowed| C{"Receipt outcome?"}
    C -->|Fresh reservation| D["Continue the fresh operation; see US-GUARD-01"]
    C -->|Conflict, pending or invalid stored state| X
    C -->|Completed match| E{"Stored result readable and within limit?"}
    E -->|No| X
    E -->|Yes| F{"Replay policy permits result?"}
    F -->|Denied or invalid replacement| X
    F -->|Original allowed| G["Prepare stored result for this response"]
    F -->|Redacted| H["Prepare replacement for this response; receipt stays unchanged"]
    G --> I{"Operation settles, releases savepoint and stays live?"}
    H --> I
    I -->|No| X
    I -->|Yes, managed call| J{"Managed commit succeeds?"}
    J -->|Yes| R["Host receives committed replayed outcome"]
    J -->|No| X
    I -->|Yes, caller transaction| K["Host receives provisional replayed outcome and owns commit or rollback"]
```

## Code flow

Scope: the shared reservation and replay branch of `execute` and `executeIn`. The [managed flow](US-GUARD-01-execute-command.md#code-flow) and [caller-owned flow](US-GUARD-02-compose-transaction.md#code-flow) trace input, schema and access admission and resume after the replay result or error reaches `#runClaimed`.

```mermaid
flowchart TD
    A["execute or executeIn passes schema checks and authorizeAccess in #runClaimed"] --> G["#reserveAndRun checks liveness and attempts pending receipt insert"]
    A -->|Setup or access rejects| X["Return failure through the entry path"]
    G -->|Inserted| N["Fresh reservation joins execution in US-GUARD-01"]
    G -->|Insert error| Z
    G -->|Insert skipped| I["Look up by command ID or request key in operation/actor namespace"]
    I -->|No receipt| J{"Backend arbitration?"}
    J -->|SQLite| S["E_RECEIPT_SCHEMA"]
    J -->|PostgreSQL| P["Retry reservation with identity arbitration"]
    S --> Z
    P -->|Unique conflict| PERR["E_RECEIPT_RETRY for receipt identity; E_RECEIPT_SCHEMA otherwise"]
    PERR --> Z
    P -->|Reservation succeeds| N
    P -->|Other error| Z
    I -->|Lookup failure, identity/hash conflict, pending or unknown state| Z
    I -->|Completed match| LIVE["Check live transaction"]
    LIVE -->|Lost| Z
    LIVE -->|Live| K["parseStoredResult checks readability and byte limit"]
    K -->|Invalid| L["E_INVALID_COMMAND_RESULT; replay callback is not called"]
    L --> Z
    K -->|Valid, covered by access| POST["Check liveness before acting on policy result"]
    K -->|Valid, authorizeReplay configured| T["Call with context, separate result copy and matched identity"]
    T -->|Throws| Z
    T -->|Returns| POST
    POST -->|Lost| Z
    POST -->|No redaction| M["Select original stored result"]
    POST -->|Invalid return shape| O["InvalidArgumentsException"]
    O --> Z
    POST -->|Redaction| Q["Serialize and parse replacement within result byte limit"]
    Q -->|Invalid JSON data or excess size| R["E_INVALID_COMMAND_RESULT"]
    R --> Z
    Q -->|Valid| U["Select replacement for this response"]
    M --> V["Prepare replayed=true outcome; stored receipt is unchanged"]
    U --> V
    V --> W["Return outcome to shared settlement and owner transaction path"]
    Z["Throw to #runClaimed for shared savepoint/frame cleanup"]
```

**Code references:** [Input and replay policy](../src/receipts.ts), [operation policy and callback types](../src/types.ts), [error classes](../src/errors.ts), [SQLite schema checks](../src/receipt_schema.ts), [PostgreSQL schema checks](../src/postgres_receipt_schema.ts), [managed execution flow](US-GUARD-01-execute-command.md#code-flow), [host transaction flow](US-GUARD-02-compose-transaction.md#code-flow), [receipt recovery guidance](US-GUARD-04-operate-receipts.md).
