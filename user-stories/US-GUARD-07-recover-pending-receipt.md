# US-GUARD-07 — Recover an orphaned pending receipt

As an application operator, I want to remove a confirmed orphaned pending receipt so that a safe retry can reserve the identity again.

**Status:** Operator
**Access:** Trusted host maintenance code with a standalone supported Lucid connection. The operator must stop in-flight attempts and establish that rerunning the operation is safe.
**Entry:** Call `requestDeduplicator.recoverPendingReceipt(client, receiptId)` from host maintenance code.
**Documentation:** [Recover an orphaned pending receipt](../README.md#recover-an-orphaned-pending-receipt)
**Source:** [Recovery and writer transaction](../src/receipts.ts#L1021), [receipt schema](../src/receipt_schema.ts)
**Coverage:** [Targeted recovery tests](../tests/recover_pending_receipt.spec.ts)

## Acceptance criteria

- Pause traffic and jobs for the affected operation and wait for in-flight attempts to finish. Investigate how the orphan remained and reconcile any committed writes and external effects, including delivered outbox entries. If running again could duplicate an effect, keep the receipt.
- Supply the exact stored `request_receipts.id` as a string. This is the generated receipt row ID. A transaction client, including Lucid's global test transaction client, is refused before recovery begins. The host chooses how to inspect receipts and expose the maintenance action.
- The API opens its own Lucid transaction and verifies the receipt table before deleting. SQLite uses `main.request_receipts` and exact BINARY comparisons for the ID and `pending` state. PostgreSQL uses the first permanent receipt table on the active non-temporary search path and exact `C` comparisons. Both delete only rows matching that ID with state `pending` and SQL `NULL` result. Receipt age, command ID and request key are outside the selection criteria.
- `true` means one eligible row was deleted and the maintenance transaction committed. `false` means no eligible row was deleted, for example if the exact ID is absent, its state is not exactly `pending`, or its result is not SQL `NULL`. If more than one eligible row shares the ID, the operation rolls back all deletions and raises `E_RECEIPT_SCHEMA`. Other rows and their replay results are unaffected. A connection, lock, schema or transaction failure rejects the operation.
- Keep the affected action paused until recovery resolves. A subsequent matching request can reserve and execute fresh under its current authorisation. A completed receipt still follows the [normal replay policy](US-GUARD-03-authorize-replay.md).

## User flow

```mermaid
flowchart TD
    A["Pause the affected action and wait for in-flight attempts"] --> B["Inspect the pending receipt and reconcile any committed effects"]
    B --> C{"Safe to run the operation again?"}
    C -->|No or uncertain| D["Keep the receipt"]
    C -->|Yes| E["Request removal using the stored receipt ID"]
    E -->|Removed| F["Allow the next matching request to run fresh"]
    E -->|No eligible row| G["Check the current receipt before resuming"]
    E -->|Recovery fails| H["Resolve the failure before resuming"]
```

## Code flow

Operator investigation is owned by the host. A later retry joins [managed execution](US-GUARD-01-execute-command.md) or [host-owned execution](US-GUARD-02-compose-transaction.md).

```mermaid
flowchart TD
    A["recoverPendingReceipt receives client and stored receipt ID"] --> B["Refuse a transaction client and assertSupportedConnection"]
    B -->|Client rejected| X["Reject before opening maintenance transaction"]
    B -->|Accepted| C["#withLockedReceipts opens and binds its own Lucid transaction"]
    C --> D["Verify main SQLite storage under writer lock or resolve and lock the permanent PostgreSQL table"]
    D --> E["#assertOpenTransaction then delete by exact ID, pending state and null result using binary-exact comparison"]
    E -->|One row deleted| F["Prepare true"]
    E -->|Multiple rows deleted| R
    E -->|No eligible row| G["Prepare false"]
    F --> H["#assertOpenTransaction, then Lucid commits"]
    G --> H
    H -->|Committed| I["Return the deletion result"]
    C -->|Transaction or binding error| R["Reject; Lucid handles cleanup for an opened transaction"]
    D -->|Lock or schema error| R
    E -->|Liveness or delete error| R
    H -->|Liveness or commit error| R
```

**Code references:** [Public API](../index.ts), [recovery and shared maintenance transaction](../src/receipts.ts#L1021), [SQLite writer locking](../src/receipt_schema.ts), [PostgreSQL qualified table](../src/postgres_receipt_schema.ts), [transaction loss](US-GUARD-06-recover-transaction.md).
