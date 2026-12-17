# US-GUARD-05 — Remove completed receipts past the retry horizon

As an application operator, I want to prune completed receipts only after clients can no longer legitimately retry them so that storage is bounded without reopening recent operations.

**Status:** Operator
**Access:** Host scheduler/operator with a supported better-sqlite3 or PostgreSQL connection and authority to choose retention.
**Entry:** `requestDeduplicator.pruneReceipts(client, { olderThan })`; no package scheduler or Ace pruning command is provided.
**Documentation:** [Pruning contract](../README.md#contracts).
**Source:** [pruneReceipts](../src/receipts.ts#L929).
**Coverage:** [Prune tests](../tests/prune.spec.ts), [PostgreSQL cutoff in year 10000](../tests/postgres.spec.ts#L78-L84).

## Acceptance criteria

- `olderThan` is a required JavaScript `Date` supplied by the host. No retention default exists; choose it based on the maximum client retry horizon.
- Only completed receipts last updated strictly before the UTC cutoff are deleted; retention starts at completion and equal-cutoff rows remain. For a UTC year above 9999, all eligible completed rows qualify; a cutoff before year zero removes none. SQLite uses the stored `state` column collation, while PostgreSQL compares `state` exactly. See the [retention and cutoff boundary tests](../tests/identity.spec.ts#L310-L373) and [legacy SQLite collation test](../tests/receipt_controls.spec.ts#L36-L78). Pending rows remain. A confirmed orphan has a [separate targeted recovery action](US-GUARD-07-recover-pending-receipt.md).
- The caller supplies a supported SQLite or PostgreSQL connection client. A transaction client, including Lucid's global test transaction client, is rejected before deletion.
- Each batch opens its own transaction, locks and verifies storage, and checks that the transaction is open before and after the batch. PostgreSQL deletes up to 1,000 physical rows. SQLite selects up to 1,000 IDs and can delete more rows if eligible IDs are repeated or `NULL`. It pauses between committed batches so other work can proceed.
- SQLite finishes when a batch deletes fewer than 1,000 rows. After a short PostgreSQL batch, the guard checks for remaining eligible rows inside that transaction. If two successive committed batches delete nothing and eligible rows remain, the guard raises `E_RECEIPT_SCHEMA`. The method returns the total deleted-row count after the last batch commits. A later call using a deleted identity can execute fresh.
- A failure in a later batch rejects the call and leaves earlier batches deleted. Those receipts were eligible for the same cutoff, so calling again deletes the remainder.
- Invalid dates, incompatible schemas, lost transactions and database errors reject the call. The host owns the schedule and retention cutoff.

## User flow

```mermaid
flowchart TD
    A["Operator selects cutoff beyond client retry horizon"] --> B["Scheduled host calls pruneReceipts"]
    B --> C{"Pruning run finishes?"}
    C -->|No| D["Earlier committed batches stay deleted. Correct the failure and run again"]
    C -->|Yes| E["Receive removed-row count"]
    E --> F["Deleted receipt identities may execute fresh later"]
```

## Code flow

The public pruning API manages the Lucid transaction. The host chooses the cutoff and schedules the call.

```mermaid
flowchart TD
    A["pruneReceipts(client, options)"] --> B{"Transaction client?"}
    B -->|Yes| X["Reject before deleting"]
    B -->|No| C["assertSupportedConnection then convert olderThan to UTC ISO text"]
    C -->|Invalid| X
    C -->|Valid| T["#withLockedReceipts opens and binds a Lucid transaction"]
    T --> L["Take the SQLite writer lock or PostgreSQL table lock and verify schema"]
    L --> G{"Transaction still open?"}
    G -->|Yes| V{"Cutoff begins with +?"}
    V -->|Yes| P["Filter completed rows only"]
    V -->|No| D["Filter completed rows with updated_at strictly before cutoff"]
    P --> E{"Database?"}
    D --> E
    E -->|SQLite| S["Select up to 1,000 IDs; delete eligible matching and NULL-ID rows"]
    E -->|PostgreSQL| PG["Delete up to 1,000 physical rows; check remaining eligibility after a short batch"]
    S --> F["Check transaction, commit batch and add deleted count"]
    PG --> F
    F --> H{"Another batch needed?"}
    H -->|Yes| G2{"Two consecutive zero-delete PostgreSQL batches?"}
    G2 -->|No| W["Pause, then start the next batch"]
    G2 -->|Yes| ERR["Reject with E_RECEIPT_SCHEMA after the committed batches"]
    W --> T
    H -->|No| N["Return the total deleted-row count"]
    T -->|Opening transaction fails| X2["Propagate transaction startup error"]
    T -->|Binding fails| R
    L -->|Error| R["Reject after Lucid attempts rollback"]
    G -->|No| R
    S -->|Error| R
    PG -->|Error| R
    F -->|Error| R
```

**Code references:** [pruneReceipts](../src/receipts.ts#L929), [PruneOptions](../src/types.ts#L155), [pruning tests](../tests/prune.spec.ts), [maintenance recipe](../docs/recipes/prune-receipts.md).
