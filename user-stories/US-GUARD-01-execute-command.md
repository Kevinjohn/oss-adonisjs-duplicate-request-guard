# US-GUARD-01 — Run a deduplicated operation once

As an operation caller, I want to reuse the same operation identity on retries so that I get the first result instead of applying the change twice.

**Status:** Current when using a supported better-sqlite3 connection and the required receipts migration.
**Access:** Host authenticates the actor, establishes the scope, and authorises access. The operation name and actor define the receipt namespace. Replay requires a matching operation identity, scope, and payload.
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

- The package validates the replay policy and identity and takes a frozen canonical JSON payload snapshot before acquiring SQLite's writer lock. `authorizeAccess` runs after verifying the required receipt indexes and before reservation.
- The package uses the same canonical hash as earlier releases. Requests and saved results still have to fall within the configured byte limits.
- `Operation` requires `name`, `authorizeAccess`, `work`, and one [replay policy](../README.md#replay-visibility). Omitting `authorizeExecute` allows fresh execution after access authorisation and parsing. Use only the provided `trx` for database changes.
- A fresh reservation calls `parseAuthorization(raw)` when present, then `authorizeExecute(context, authorization)` when present, then `work(context, authorization)`. Context contains `actorId`, `scopeId`, the frozen `payload` snapshot and `trx`. The parser receives only `raw`. The package stores a plain JSON result within the depth and byte limits in the same transaction and returns the original value with `replayed: false`. `execute` opens one transaction and does not retry automatically.
- Within the receipt namespace, reusing a command ID or request key finds an existing receipt. A mismatch in either value, scope, or payload reports a conflict.
- A matching completed receipt passes the result byte limit and [replay policy](US-GUARD-03-authorize-replay.md) before returning the original or redacted result with `replayed: true`. Any matching receipt whose state is not completed reports that the operation is in progress, including re-entry from `work` or `authorizeExecute` with the same `trx` and matching values.
- A fresh-path failure after the savepoint opens triggers rollback of its receipt and writes. If SQLite already ended the transaction, savepoint cleanup can fail; the original error is preserved and the host must abandon that transaction ([US-GUARD-06](US-GUARD-06-recover-transaction.md)).
- Non-JSON values (including cycles, dates, non-finite numbers, symbols and class instances) are refused; `-0` replays as `0`.

- Preserve the operation identity on retries. Property order does not change the payload hash. Changing the scope or a JSON value while reusing the operation identity conflicts within the same receipt namespace. Invalid input raises `E_INVALID_COMMAND_VALUE`; an invalid work result raises `E_INVALID_COMMAND_RESULT` and rolls back the work. See [identity cases](../tests/identity.spec.ts) and [JSON value cases](../tests/values.spec.ts).

## User flow

```mermaid
flowchart TD
    A["Caller submits an operation identity (command ID and request key) and payload"] --> B["Host authenticates the actor and establishes scope"]
    B --> V{"Operation identity, scope and payload valid?"}
    V -->|No| X["Refuse invalid input"]
    V -->|Yes| S{"Required receipt indexes available?"}
    S -->|Yes| C["Check current access"]
    S -->|No| F2["Report schema error to the operator"]
    C --> C2{"Access allowed?"}
    C2 -->|No| C3["Refuse; no new receipt; an existing receipt is unchanged"]
    C2 -->|Yes| D{"Reservation outcome?"}
    D -->|Completed and matching| R{"Stored result fits limits and replay is authorised?"}
    R -->|No| R2["Refuse; stored receipt is kept"]
    R -->|Yes or callback omitted| E["Return first result"]
    D -->|Conflict or pending| F["Return mapped conflict or in-progress error"]
    D -->|Unexpected unique conflict| F2
    D -->|Fresh| P["Parse authorisation and check execute permission, if configured"]
    P -->|Denied or invalid| I
    P -->|Allowed| G["Run operation"]
    G --> H{"Work returns a result?"}
    H -->|No| I["Attempt rollback; if transaction is lost, abandon it before retry"]
    H -->|Yes| Q{"Result is valid JSON within limits?"}
    Q -->|No| I
    Q -->|Yes| W{"Receipt completion succeeds?"}
    W -->|No| I
    W -->|Yes| J{"Managed commit succeeds?"}
    J -->|Yes| K["Return fresh result"]
    J -->|No| L["Report commit failure; host decides recovery"]
```

## Code flow

Scope: package operation path; caller authentication, HTTP response shaping, and response presentation remain host-owned; operation callbacks must be database-only.

```mermaid
flowchart TD
    A["execute(client, operation, input, limits?)"] --> B["Reject transaction client; assertSupportedConnection"]
    B -->|Refused| X2["Propagate error"]
    B --> B2["snapshotInput validates limits and hashes scope and the frozen JSON payload"]
    B2 -->|Invalid input| X2
    B2 --> B3["client.transaction opens the managed transaction"]
    B3 -->|Transaction open fails| X2
    B3 --> C["#executeInTransaction validates connection and claims frame"]
    C -->|Admission error| T
    C --> V["Bind live driver; no-op UPDATE takes writer lock; verify the receipt indexes"]
    V --> D["Open SAVEPOINT"]
    V -->|Error| T["Reject; managed transaction rolls back"]
    D -->|Savepoint error| T
    D --> D2["authorizeAccess"]
    D2 --> E["unique reservation arbitration"]
    E --> F{"INSERT reserved a row?"}
    E -->|Error| Y
    F -->|No| G["Find receipt in the namespace by command ID or request key, then compare operation identity and hash"]
    G -->|No matching row| S["E_RECEIPT_SCHEMA"]
    S --> Y
    G -->|Mismatch or pending| X["conflict or in-progress error"]
    G -->|Completed and matching| L["Validate stored result and apply replay policy (US-GUARD-03)"]
    F -->|Yes| H["parseAuthorization (fresh-only parsing); authorizeExecute (transactional authorisation callback); work (the operation)"]
    H --> I["Validate and serialise work result; completeReceipt requires one pending row"]
    I --> J["Build replayed=false outcome"]
    L --> K["#assertSettled; release savepoint"]
    J --> K
    K --> M["Release frame; Lucid commits managed transaction"]
    M -->|Commit fails| X2
    M -->|Commit succeeds| O["Remember verified schema version; return outcome"]
    K -->|Release or settlement error| Y
    D2 -->|Error| Y["Abort and await nested children; attempt savepoint rollback; rethrow"]
    X --> Y
    L -->|Invalid result or replay denial| Y
    H -->|Error| Y
    I -->|Error| Y
    Y --> T
```

**Code references:** [API](../index.ts), [execution](../src/receipts.ts), [receipt schema checks](../src/receipt_schema.ts), [Operation and ReceiptLimits](../src/types.ts).
