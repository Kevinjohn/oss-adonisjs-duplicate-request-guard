# US-GUARD-01 — Run a deduplicated operation once

As an operation caller, I want to reuse the same operation identity on retries so that I can recover the result allowed by current permissions without applying the change twice.

**Status:** Current when using a supported better-sqlite3 connection and the required receipts migration.
**Access:** Host authenticates the actor, establishes the scope, and authorises access. The operation name and actor define the receipt namespace. Replay requires a matching operation identity, scope and payload, plus current access and the operation’s replay policy.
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

- The package validates the replay policy and identity and takes a frozen canonical JSON payload snapshot before acquiring SQLite's writer lock. `authorizeAccess` runs before reservation, after verifying the required receipt indexes, opening the savepoint and checking that the operation is still live.
- The package uses the same canonical hash as earlier releases. Requests and saved results still have to fall within the configured byte limits.
- `Operation` requires `name`, `authorizeAccess`, `work`, and one [replay policy](../README.md#replay-visibility). Omitting `authorizeExecute` allows fresh execution after access authorisation and parsing. Use only the provided `trx` for database changes.
- A fresh reservation calls `parseAuthorization(raw)` when present, then `authorizeExecute(context, authorization)` when present, then `work(context, authorization)`. Context contains `actorId`, `scopeId`, the frozen `payload` snapshot and `trx`. The parser receives only `raw`. The package stores a plain JSON result within the depth and byte limits in the same transaction. On success, `execute` returns the original value with `replayed: false` after the managed transaction commits. `execute` opens one transaction and does not retry automatically.
- A missing or incompatible receipt schema can raise `E_RECEIPT_SCHEMA` during pre-access verification. Reservation also raises it if the insert is skipped and neither ID finds a receipt in the namespace. See [US-GUARD-04](US-GUARD-04-operate-receipts.md) for corrective migration guidance.
- Within the receipt namespace, reusing a command ID or request key finds an existing receipt. A mismatch in either value, scope, or payload reports a conflict.
- A matching completed receipt must contain readable JSON within the result byte limit and pass the [replay policy](US-GUARD-03-authorize-replay.md) before returning the original or redacted result with `replayed: true`. A matching pending receipt reports that the operation is in progress, including re-entry from callbacks with the same `trx` and matching values. An unknown stored state raises `E_RECEIPT_CORRUPT` through the `errors` namespace.
- A failure while the savepoint is open causes the guard to attempt savepoint rollback and Lucid to attempt managed rollback. If release succeeds but the following liveness check fails, the guard does not roll back the released savepoint; the managed owner still attempts rollback. Savepoint cleanup can fail, including when SQLite already ended the transaction. An ended transaction must be abandoned ([US-GUARD-06](US-GUARD-06-recover-transaction.md)).
- Non-JSON values (including cycles, dates, non-finite numbers, symbols and class instances) are refused; `-0` replays as `0`.

- Preserve the operation identity on retries. Property order does not change the payload hash. Changing the scope or a JSON value while reusing the operation identity conflicts within the same receipt namespace. An invalid identity or payload raises `E_INVALID_COMMAND_VALUE`. An invalid replay policy or limits raise `InvalidArgumentsException`. An invalid work result raises `E_INVALID_COMMAND_RESULT` and triggers rollback attempts. See [identity cases](../tests/identity.spec.ts) and [JSON value cases](../tests/values.spec.ts).

## User flow

```mermaid
flowchart TD
    A["Caller submits an operation identity (command ID and request key) and payload"] --> B["Host authenticates the actor and establishes scope"]
    B --> C0{"Base client and connection supported?"}
    C0 -->|No| A0["Report connection or client refusal"]
    C0 -->|Yes| V{"Replay policy, limits, identity and payload valid?"}
    V -->|No| X["Refuse invalid input"]
    V -->|Yes| T{"Managed transaction starts and admits the operation?"}
    T -->|No| T1["Report transaction start or admission failure"]
    T -->|Yes| S{"Writer lock, receipt schema and savepoint ready?"}
    S -->|Schema refusal| F2["Report schema error to the operator"]
    S -->|Binding, lock, other SQL or savepoint error| T2["Report transaction setup failure"]
    S -->|Yes| C["Check current access if the operation is still live"]
    C --> C2{"Access allowed?"}
    C2 -->|No or liveness failure| I
    C2 -->|Yes| D{"Reservation outcome?"}
    D -->|Completed and matching| R{"Stored result is readable, fits limits and replay is authorised?"}
    R -->|No| I
    R -->|Yes| E["Prepare original or redacted replay result"]
    E --> J
    D -->|Conflict or pending| F["Reject with conflict or in-progress error"]
    F --> I
    D -->|SQL or liveness failure| U["Reject with reservation failure"]
    U --> I
    D -->|Insert skipped without a scoped receipt| F3["Reject with receipt schema error"]
    F3 --> I
    D -->|Fresh| P["Parse authorisation and check execute permission, if configured"]
    P -->|Denied or invalid| I
    P -->|Allowed| G["Run operation"]
    G --> H{"Work returns a result?"}
    H -->|No| I["Attempt savepoint cleanup and managed rollback"]
    H -->|Yes| Q{"Result is valid JSON within limits?"}
    Q -->|No| I
    Q -->|Yes| W{"Receipt completion succeeds?"}
    W -->|No| I
    W -->|Yes| J{"Operation settled and savepoint released?"}
    J -->|No| I
    J -->|Yes| M{"Managed commit succeeds?"}
    M -->|Yes| K["Return fresh or replayed outcome"]
    M -->|No| L["Lucid attempts rollback and the call rejects"]
```

## Code flow

Scope: package operation path; caller authentication, HTTP response shaping, and response presentation remain host-owned; operation callbacks must be database-only.

```mermaid
flowchart TD
    A["execute(client, operation, input, limits?)"] --> B["Reject transaction client; assertSupportedConnection"]
    B -->|Refused| X2["Propagate error"]
    B --> B2["snapshotInput validates replay policy and limits, then hashes scope and the frozen JSON payload"]
    B2 -->|Invalid input| X2
    B2 --> B3["client.transaction opens the managed transaction"]
    B3 -->|Transaction open fails| X2
    B3 --> C["#executeInTransaction validates transaction and connection and claims frame"]
    C -->|Admission error| T
    C --> V["#bindOpenTransaction binds the driver; #assertLive checks the owner"]
    V -->|Binding or liveness error| FR
    V --> S0["ReceiptSchema.lockAndVerify takes writer lock and verifies indexes"]
    S0 -->|E_RECEIPT_SCHEMA| FR
    S0 -->|Other writer lock or SQL failure| FR
    S0 --> D["Check liveness and open SAVEPOINT"]
    D -->|Liveness or savepoint error| FR
    D --> D2["Check liveness, then call authorizeAccess"]
    D2 --> E["unique reservation arbitration"]
    E --> F{"INSERT reserved a row?"}
    E -->|Reservation SQL or liveness error| Y
    F -->|No| G["Find receipt in the namespace by command ID or request key, then compare operation identity and hash"]
    G -->|Lookup SQL or liveness error| Y
    G -->|No matching row| S["E_RECEIPT_SCHEMA"]
    S --> Y
    G -->|Mismatch, pending or invalid state| X["Conflict, in-progress or corrupt-receipt error"]
    G -->|Completed and matching| L["Validate stored result and apply replay policy (US-GUARD-03)"]
    F -->|Yes| H["Call optional parseAuthorization and authorizeExecute, then work"]
    H --> I["Validate and serialise work result; completeReceipt requires one pending row"]
    I --> J["Build replayed=false outcome"]
    L --> J2["Build replayed=true outcome"]
    J2 --> K["#assertSettled, then RELEASE SAVEPOINT"]
    J --> K
    K --> V2["Confirm release, then check liveness"]
    V2 -->|Live| M["Release frame; Lucid commits managed transaction"]
    V2 -->|Lost after release| FR
    M -->|Commit fails| T
    M -->|Commit succeeds| O["Remember verified schema version; return outcome"]
    K -->|Release or settlement error| Y
    D2 -->|Error| Y["Abort and await nested children; attempt savepoint rollback; rethrow"]
    X --> Y
    L -->|Invalid result or replay denial| Y
    H -->|Error| Y
    I -->|Error| Y
    Y --> FR["Release frame"]
    FR --> T["Lucid attempts managed rollback; execute rejects"]
```

**Code references:** [API](../index.ts), [execution](../src/receipts.ts), [receipt schema checks](../src/receipt_schema.ts), [replay flow](US-GUARD-03-authorize-replay.md#code-flow), [Operation and ReceiptLimits](../src/types.ts).
