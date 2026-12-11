# US-GUARD-06 — Recover after a transaction ends unexpectedly

As the host transaction owner, I want to recognise when the database has ended my transaction so that I can abandon the stale client and safely rerun eligible database work.

**Status:** Current
**Access:** Host transaction owner on a supported SQLite or PostgreSQL connection.
**Entry:** A failed deduplicated call, or a subsequent `requestDeduplicator.executeIn(trx, operation, input)` on the affected client.
**Documentation:** [Transaction contracts](../README.md#contracts)
**Source:** [Connection watcher](../src/connection_watcher.ts), [transaction admission](../src/receipts.ts#L417)
**Coverage:** [SQLite transaction loss and recovery](../tests/lost_transaction.spec.ts), [PostgreSQL receipts](../tests/postgres.spec.ts)

## Acceptance criteria

- SQLite's watcher observes query and pool events only after it is armed. An error that aborts the transaction can reach the host as the original driver error; a later deduplicated operation on that client raises `E_TRANSACTION_LOST` before its callbacks run. A raw host commit or rollback ends that owner. An ordinary statement failure that leaves the transaction open allows further operations.
- PostgreSQL verifies the owner transaction identity. A statement error inside an active operation savepoint is rolled back to that savepoint, which can leave the host transaction usable. If an earlier host query left the owner failed, `executeIn` refuses callbacks and can surface PostgreSQL's native `25P02`; the host may recover through a savepoint it opened before the failure, then continue with the same owner. A committed, rolled-back or replaced owner is lost and must be abandoned.
- Catching an abort, opening a savepoint after the owner was lost, or starting a child transaction on the affected connection cannot revive that owner. An enclosing deduplicated call that swallowed the loss is stopped at its next liveness check.
- Abandon a lost owner’s scope. A newly acquired transaction on the same pooled connection can run operations again. A late call on an already completed client leaves the new owner usable.
- Lucid attempts rollback for a managed `execute` after transaction loss. The host checks for effects that may have committed before deciding whether the application operation can be attempted again. Preserve the original identity and payload on a safe retry.
- Watchers start at the first deduplicated call or an explicit `assertSupportedConnection` check. Arm them at application boot and after reopening a connection to cover earlier host queries. Await statements sequentially: unawaited queries may evade observation, and ordinary host queries on a lost transaction can autocommit. Do not continue issuing queries on a lost transaction. For Account Kit composition and callback reruns, see [US-GUARD-02](US-GUARD-02-compose-transaction.md); its released fixture is SQLite-only.

## User flow

```mermaid
flowchart TD
    A["A guarded call or watched host statement fails"] --> B{"Did the owner transaction end?"}
    B -->|No, scope still usable| C["Receive the operation or query error and decide whether to continue"]
    B -->|No, PostgreSQL scope remains failed| D["Receive 25P02 before callbacks if attempting another guarded call"]
    D --> K{"Can the host recover to an earlier savepoint?"}
    K -->|Yes| J["Roll back to that savepoint and recover the same owner"]
    K -->|No or host chooses to end it| M["Roll back the transaction"]
    J --> I["Retry in the recovered transaction if safe"]
    B -->|Yes or owner replaced| E["Stop querying the stale client; receive the original failure or E_TRANSACTION_LOST"]
    E --> F{"Can the host retry this database work?"}
    F -->|Yes| G["Run it in a new transaction with the same request identity and payload"]
    F -->|No| H["Return the failure"]
```

## Code flow

Scope: transaction ownership, loss detection and host recovery through `executeIn`. See [US-GUARD-01](US-GUARD-01-execute-command.md#code-flow) for managed rollback and [US-GUARD-02](US-GUARD-02-compose-transaction.md#code-flow) for the full caller-owned operation.

```mermaid
flowchart TD
    W["ConnectionWatcher.watch arms query and pool observation; PostgresConnectionWatcher tracks transaction commands and failed state"] --> Q{"Does observation prove this owner ended or was replaced?"}
    Q -->|Owner ended or replaced| L["Mark the lease lost"]
    Q -->|No or uncertain| N["Recheck transaction state and identity at execution"]
    L --> R["Pool acquireSuccess starts a successor lease; stale Lucid client stays refused"]
    A["executeIn dispatches to #executeInTransaction"] --> B["Check client and connection, claim frame, then snapshot input"]
    B -->|Invalid input| E2["Propagate; release frame"]
    B -->|Valid input| C["#runClaimed -> #bindOpenTransaction checks Lucid state, binds driver and verifies PostgreSQL xact identity"]
    C -->|Completed, lost or replaced owner| E["E_TRANSACTION_LOST before callbacks; release frame"]
    L -.-> C
    C -->|PostgreSQL owner is known failed| P["#probeKnownFailedPostgresTransaction runs SELECT 1"]
    P -->|Native failure such as 25P02| H["Propagate driver error and release frame before callbacks"]
    P -->|Unexpected success| E
    C -->|Other driver failure| E2
    N -.-> C
    C -->|Owner is live| RUN["#runClaimed follows US-GUARD-01 or 02 and checks liveness at operation boundaries"]
    RUN -->|Error with savepoint potentially open| U["Abort open children and attempt #rollBack where ownership allows"]
    RUN -->|Loss after savepoint release| E2
    RUN -->|Operation settles and owner stays live| OUT["Retire frame and return through the entry path"]
    U -->|Cleanup succeeds, fails or is skipped| E2
    H -->|Host restores owner to earlier savepoint| A
    H -->|Host rolls back| END["End outer transaction"]
```

**Code references:** [ConnectionWatcher.watch and SQLite observation](../src/connection_watcher.ts#L79), [PostgresConnectionWatcher transaction verification](../src/postgres_connection_watcher.ts#L258), [#bindOpenTransaction and failed-owner probe](../src/receipts.ts#L417), [#assertLive](../src/receipts.ts#L456), [#rollBack](../src/receipts.ts#L490), [#runClaimed](../src/receipts.ts#L562), [executeIn entry and frame admission](../src/receipts.ts#L846), [E_TRANSACTION_LOST](../src/errors.ts#L189), [PostgreSQL failed-owner and savepoint recovery coverage](../tests/postgres.spec.ts#L857), [PostgreSQL host-savepoint recovery coverage](../tests/postgres.spec.ts#L1256), [SQLite loss coverage](../tests/lost_transaction.spec.ts#L28).

If an early commit left a durable pending receipt, the operator investigates and may remove it through [US-GUARD-07](US-GUARD-07-recover-pending-receipt.md) before the host resumes the action.
