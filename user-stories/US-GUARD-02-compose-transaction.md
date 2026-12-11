# US-GUARD-02 — Deduplicate an operation inside a host transaction

As a transaction owner, I want a deduplicated operation to share my transaction so that its receipt and writes commit or roll back with the surrounding application work.

**Status:** Current
**Access:** The host owns an active transaction on a [supported database connection](US-GUARD-04-operate-receipts.md). Account Kit’s `withCurrent` is one possible owner. Await calls on the shared transaction or use supported nesting. The operation must declare one replay policy and pass current access.
**Entry:** Call `requestDeduplicator.executeIn(trx, operation, input)` inside the transaction callback.
**Documentation:** [README transaction contracts](../README.md#contracts)
**Source:** [`executeIn`](../src/receipts.ts)
**Coverage:** [Nesting](../tests/nesting.spec.ts), [rollback](../tests/rollback.spec.ts), [live PostgreSQL](../tests/postgres.spec.ts), and [Account Kit composition on SQLite](../tests/fixtures/account-kit/tests/kit.spec.ts) using the released [v0.17.3 archive](https://github.com/Kevinjohn/oss-adonisjs-account-kit/releases/download/v0.17.3/kevinjohn-adonisjs-account-kit-0.17.3.tgz).

## Acceptance criteria

- Inputs: `trx` (required; must be a transaction client on a supported connection), `operation` (an `Operation`), and `input` (`ExecuteInput`: `actorId`, `scopeId`, `payload`, `requestIdentity` (`commandId` and `requestKey`), optional `authorization`). An optional fourth argument sets host [receipt limits](../README.md#receipt-limits). Returns `Promise<Outcome<Result>>`, that is `{ replayed, result }`.
- PostgreSQL hosts use `READ COMMITTED` as documented in [connection contracts](../README.md#contracts). The guard verifies transaction identity and receipt schema but does not validate the host's isolation level.
- `execute` rejects transaction clients; `executeIn` rejects non-transaction clients (`InvalidArgumentsException`). Calling `execute` with a base connection inside another transaction is not detected as such and can instead time out acquiring a pooled connection.
- After checking the client, `executeIn` claims its frame and snapshots the [replay policy](../README.md#replay-visibility) and input. It then binds and checks the live transaction. SQLite locks and verifies receipt storage before the savepoint. PostgreSQL opens the savepoint before resolving, locking and verifying storage. After `authorizeAccess`, PostgreSQL rechecks the table's identity and inheritance before reserving a receipt. Nested `executeIn` is supported from the innermost operation’s transactional authorisation callbacks or work.
- Current access runs inside the savepoint before reservation. After fresh work succeeds, the guard validates the result and completes the receipt. A matching completed receipt follows the [replay flow](US-GUARD-03-authorize-replay.md#code-flow) and keeps its stored result even after an allowed redaction.
- Sibling calls, calls with lost async context and calls from a parent that has already returned fail immediately with `E_CONCURRENT_OPERATION`. A late nested call from a still-innermost closing or aborted frame, or a parent finishing with an open nested operation, fails with `E_UNAWAITED_NESTED_OPERATION`. Parent unwinding marks every open descendant aborted and waits for its children to settle before rollback. It observes each aborted promise, including a grandchild that settles before its own parent unwinds. Awaiting an aborted call still rejects. A dropped failure that settled without an ancestor abort remains unhandled. A child that never settles keeps the parent waiting.
- A nested Lucid client (`trx.transaction()`) shares its parent transaction's operation stack: `executeIn` on it from the innermost operation's callbacks or work runs as a nested operation, and an unawaited or sibling call on it fails as it would on `trx`.
- Authorisation callbacks and `work` must be database-only and safe to rerun if the transaction owner reruns its callback. Do not wrap either API in an independent retry loop.
- After a failure while the savepoint is open, the guard waits for aborted children and attempts savepoint cleanup. A rejected release is rolled back when the savepoint may still exist; a successfully released savepoint is not rolled back if the following liveness check fails. A child failure or a cleanup failure can become the operation error’s `cause`. An aborted nested call can reject with `E_UNAWAITED_NESTED_OPERATION` carrying its underlying failure as `cause`.
- Await each operation before issuing another host query on `trx`. Queries on `trx` after the savepoint opens and before it is released participate in that savepoint. Cleanup can fail, including if the host ended or replaced its transaction. PostgreSQL batches that roll back to a host savepoint keep the lease live when the operation savepoint remains valid.

- A savepoint success remains provisional. The host chooses whether to commit the receipt and surrounding writes together or roll them back. After a rejection, the host may continue and commit a still-usable transaction or roll it back. A failed PostgreSQL scope may permit [recovery to an earlier host savepoint](US-GUARD-06-recover-transaction.md). Caller-owned schema verification never populates SQLite's committed-schema cache.
- In the optional Account Kit fixture, `authentication.withCurrent` commits before returning. When it reruns a SQLite transaction after a busy error, a receipt completed in the rolled-back attempt runs fresh. The fixture covers SQLite transaction composition.

## User flow

```mermaid
flowchart TD
    A["Host begins account or application transaction"] --> B["Host awaits executeIn"]
    B --> C{"Operation succeeds?"}
    C -->|No| D["Host receives failure; guard attempts cleanup if the savepoint opened"]
    D --> G{"State of the outer transaction?"}
    G -->|Ended or replaced| H["Stop querying and abandon the lost owner (US-GUARD-06)"]
    G -->|Failed PostgreSQL scope| R["Recover via an earlier host savepoint or roll back (US-GUARD-06)"]
    G -->|Still usable| E{"How does the host finish the outer transaction?"}
    C -->|Yes| P["Host receives provisional fresh or replayed outcome"]
    P --> E
    E -->|Commit| F["Remaining receipt and host changes commit together"]
    E -->|Rollback| I["Outer rollback discards provisional changes"]
```

## Code flow

Scope: package operation path; caller authentication, HTTP response shaping, and external side effects remain host-owned.

```mermaid
flowchart TD
    A["executeIn(trx, operation, input, limits?)"] --> B["#executeInTransaction requires transaction client and supported connection"]
    B -->|Invalid owner or connection| X["Reject before claiming frame"]
    B --> C["OperationFrameTracker.claim claims frame synchronously"]
    C --> V["snapshotInput validates policy, limits, identity and payload"]
    V -->|Invalid input| Z["Propagate; release frame"]
    V --> T["#runClaimed binds and checks the live transaction"]
    T -->|Bind or liveness failure| Z
    T --> S{"Database?"}
    S -->|SQLite| SQ["Take writer lock and verify receipt schema"]
    SQ -->|Failure before savepoint| Z
    SQ --> D["Open SAVEPOINT"]
    S -->|PostgreSQL| D
    D -->|SAVEPOINT creation fails| Z
    D --> PG{"PostgreSQL?"}
    PG -->|Yes| R["resolvePostgresReceiptTable locks and verifies storage"]
    R -->|Failure| G
    PG -->|No| P["Check liveness and call authorizeAccess"]
    R --> P
    P -->|Access refusal| G
    P -->|Allowed| PS{"PostgreSQL?"}
    PS -->|Yes| SC["assertPostgresReceiptTable rechecks relation identity and inheritance"]
    SC -->|Failure| G
    PS -->|No| RUN["#reserveAndRun (US-GUARD-01/03)"]
    SC --> RUN
    RUN -->|Reservation or execution fails| G
    RUN -->|Outcome prepared| E{"#assertSettled accepts the frame?"}
    E -->|Yes| F["RELEASE SAVEPOINT"]
    F -->|Success| V2["Confirm release and check liveness"]
    V2 -->|Live| K["#executeInTransaction checks liveness again before retiring the frame"]
    K -->|Live| J["Release frame and return provisional result to host"]
    K -->|Lost| Z
    V2 -->|Lost after release| G
    F -->|Release fails| G
    E -->|Failure/unwind| G["abortChildren marks open descendants aborted and observes their promises"]
    G --> Q["Wait for child runs and attach first child error when possible; roll back if the savepoint may remain open"]
    Q --> W["Reject with operation error; aborted nested run can wrap it as cause"]
    W --> Z
    C -->|Sibling, lost context or late child| H["Concurrency or unawaited error immediately"]
```

**Code references:** [execution](../src/receipts.ts), [frame admission](../src/operation_frame_tracker.ts#L91), [shared reservation and fresh execution](US-GUARD-01-execute-command.md#code-flow), [shared replay](US-GUARD-03-authorize-replay.md#code-flow), [public types](../src/types.ts)
