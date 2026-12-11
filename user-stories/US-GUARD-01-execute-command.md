# US-GUARD-01 — Run a deduplicated operation once

As an operation caller, I want to reuse the same operation identity on retries so that a completed operation is not applied twice and its permitted result can be recovered.

**Status:** Current
**Access:** The host authenticates the actor, establishes the scope and authorises access. It supplies supported connection and receipt storage as described in [US-GUARD-04](US-GUARD-04-operate-receipts.md). The operation name and actor define the receipt namespace; replay also requires matching identity, scope and payload and a valid replay policy.
**Entry:** Host code calls `requestDeduplicator.execute(client, operation, input)` with client-supplied `requestIdentity.commandId` and `requestIdentity.requestKey`.
**Documentation:** [Usage and receipt limits](../README.md#usage)
**Source:** [`execute`, `#runClaimed` and `#reserveAndRun`](../src/receipts.ts)
**Coverage:** [`execute.spec.ts`](../tests/execute.spec.ts), [`identity.spec.ts`](../tests/identity.spec.ts), [`values.spec.ts`](../tests/values.spec.ts), [`postgres.spec.ts`](../tests/postgres.spec.ts)

## Acceptance criteria

| Input                | API parameter                                             | Required/default/conditions                                                                                                                                                                                            |
| -------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operation namespace  | `operation.name`                                          | Required host-supplied string. Both the name and the encoded operation/actor tuple must fit the configured identity byte limit. An invalid value raises `InvalidArgumentsException`.                                   |
| Actor and scope      | `actorId`, `scopeId`                                      | Required host-supplied strings derived from authentication and authorisation; invalid host values raise `InvalidArgumentsException`. PostgreSQL rejects U+0000 in `scopeId` as a host argument error.                  |
| Operation identity   | `requestIdentity.commandId`, `requestIdentity.requestKey` | Both required well-formed Unicode strings within the configured UTF-8 byte limit; preserve both on retries. PostgreSQL rejects U+0000. Invalid client values raise `E_INVALID_COMMAND_VALUE`.                          |
| Operation data       | `payload`                                                 | Required plain JSON snapshot; scope and payload are hashed together. Invalid or oversized payload raises `E_INVALID_COMMAND_VALUE`; see [canonical JSON depth](REFERENCE.md#canonical-json-depth).                     |
| Opaque authorisation | `authorization`                                           | Optional; read only on a fresh reservation and passed only to `parseAuthorization`, when configured.                                                                                                                   |
| Limits               | Fourth `limits` argument                                  | Optional `ReceiptLimits`; defaults are 1,024 UTF-8 bytes per identity field and 65,536 bytes each for payload and result. Overrides must be positive safe integers. See [receipt limits](../README.md#receipt-limits). |

- `Operation` requires `name`, `authorizeAccess`, `work`, and exactly one replay policy. `parseAuthorization` is required by the type when `Authorization` excludes `undefined`; `authorizeExecute` is optional and its omission allows fresh work after access authorisation and parsing. Callback contracts and the fresh/replay distinction are in the [operation contract](../docs/reference/operation-contract.md#fresh-execution-authorization).
- `execute` refuses transaction clients with `InvalidArgumentsException`; use `executeIn` for a host-owned transaction ([US-GUARD-02](US-GUARD-02-compose-transaction.md)). Unsupported dialects or SQLite pool/writer configurations raise `RuntimeException`.
- Before access authorisation, the package validates its supported client and input and takes a frozen canonical JSON payload snapshot. SQLite takes the writer lock and checks the schema before opening the savepoint. PostgreSQL opens the savepoint, resolves and locks the table, and checks its schema. After `authorizeAccess`, PostgreSQL rechecks the table's identity and inheritance before reservation.
- A fresh reservation runs `parseAuthorization(raw)` when present, then `authorizeExecute(context, authorization)` when present, then `work(context, authorization)`. Transactional callbacks receive the host-established actor and scope, frozen payload and transaction. The parser receives only the opaque raw value. The guard saves a valid JSON result with the receipt in the same transaction. Completion must update exactly one pending receipt or raises `E_RECEIPT_NOT_PENDING`. `execute` owns one transaction and does not retry automatically.
- A matching receipt is found by either client identity within the operation/actor namespace. Both identity values, scope and payload must match. A mismatch raises `E_DUPLICATE_REQUEST_CONFLICT`; a pending receipt raises `E_DUPLICATE_REQUEST_IN_PROGRESS`. Unknown stored state raises `E_RECEIPT_CORRUPT`; unreadable or oversized stored JSON raises `E_INVALID_COMMAND_RESULT`. The [replay story](US-GUARD-03-authorize-replay.md) covers replay policy and response selection.
- Invalid operation name, replay policy, host identity or limits raise `InvalidArgumentsException`. Invalid client identity or payload raises `E_INVALID_COMMAND_VALUE`. Invalid fresh result raises `E_INVALID_COMMAND_RESULT`. Checked schema incompatibilities raise `E_RECEIPT_SCHEMA`, and some storage faults propagate as driver errors. PostgreSQL reservation races can raise `E_RECEIPT_RETRY`, which directs callers to retry with the same identity. See [error meanings](../docs/reference/errors.md).
- When work fails, the guard attempts cleanup of an open savepoint if it can still act on the transaction. A failure after release rejects the managed transaction. The owner handles rollback, including a failed commit. An ended or replaced transaction must be abandoned ([US-GUARD-06](US-GUARD-06-recover-transaction.md)).

## User flow

```mermaid
flowchart TD
    A["Host calls execute with actor, scope, payload and paired identity"] --> B{"Connection, input and replay policy accepted?"}
    B -->|No| X["Host receives the validation or setup error"]
    B -->|Yes| C{"Storage checks and current authorisation succeed?"}
    C -->|No| X
    C -->|Yes| D{"Can the request reserve or reuse a receipt?"}
    D -->|No receipt| E["Run operation once and save its result"]
    D -->|Completed match| F["Apply replay policy and prepare permitted result"]
    D -->|Conflict, pending or invalid receipt| X
    E --> G{"Operation and transaction commit succeed?"}
    F --> G
    G -->|No| X
    G -->|Yes| H["Host receives result and replayed status"]
```

## Code flow

Scope: package-owned `execute` path from the supported Lucid client to the returned outcome. Authentication and HTTP response mapping belong to the host app. See [US-GUARD-02](US-GUARD-02-compose-transaction.md#code-flow) for host-owned transactions.

```mermaid
flowchart TD
    A["execute(client, operation, input, limits?)"] --> B{"Client is not a transaction and connection is supported?"}
    B -->|No| X["Propagate client or connection configuration error"]
    B -->|Yes| C["snapshotInput validates policy, limits, identities and payload"]
    C -->|Invalid| Y["E_INVALID_COMMAND_VALUE or InvalidArgumentsException"]
    C -->|Valid| D["client.transaction calls #executeInTransaction"]
    D -->|Opening fails| Z["Propagate owner or transaction error"]
    D --> E["Check transaction client and support, claim frame, and bind live owner in #runClaimed"]
    E -->|Check, claim or bind fails| T
    E --> F{"Database dialect?"}
    F -->|better-sqlite3| G["Take writer lock; #schema.lockAndVerify before savepoint"]
    F -->|PostgreSQL| H["Open savepoint, then resolvePostgresReceiptTable locks and verifies schema"]
    G -->|Open savepoint| I["Check liveness and call authorizeAccess"]
    G -->|Schema check or savepoint creation fails| T
    H -->|Savepoint creation fails| T
    H -->|Schema check fails| R
    H --> I
    I -->|Failure or denied| R["Throw; abort nested work and attempt savepoint cleanup"]
    I -->|Allowed on PostgreSQL| J["assertPostgresReceiptTable rechecks relation identity and inheritance"]
    I -->|Allowed on SQLite| K
    J -->|Failure| R
    J -->|Ready| K["#reserveAndRun inserts pending receipt or looks up identity match"]
    K -->|Fresh, including successful PostgreSQL re-arbitration| L["parseAuthorization, authorizeExecute when configured, work and completeReceipt"]
    K -->|Conflict, pending, corrupt, schema or reservation error| R
    L -->|Failure, invalid result or E_RECEIPT_NOT_PENDING| R
    L -->|Completed| M["Prepare replayed=false outcome"]
    K -->|Completed match| N["Validate stored JSON and apply replay policy (US-GUARD-03)"]
    N -->|Replay rejected or stored JSON invalid| R
    N -->|Allowed| O["Prepare original or redacted replayed=true outcome"]
    M --> P["#assertSettled, then release savepoint"]
    O --> P
    P -->|Settlement or release fails| R
    P -->|Released| U["Confirm release and check liveness in #runClaimed and #executeInTransaction"]
    U -->|Lost after release| T
    U -->|Live| Q["Release frame; hand outcome to Lucid for commit"]
    Q -->|Commit fails| T
    Q -->|Committed| S["rememberCommitted for verified SQLite schema; return outcome"]
    R --> T["Lucid attempts managed rollback and propagates failure"]
```

**Code references:** [Public entry and transaction path](../src/receipts.ts), [SQLite receipt schema checks](../src/receipt_schema.ts), [PostgreSQL receipt schema checks](../src/postgres_receipt_schema.ts), [operation and input types](../src/types.ts), [errors](../src/errors.ts), [host transaction flow](US-GUARD-02-compose-transaction.md#code-flow), [replay flow](US-GUARD-03-authorize-replay.md#code-flow).
