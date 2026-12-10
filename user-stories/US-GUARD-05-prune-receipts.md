# US-GUARD-05 — Remove completed receipts past the retry horizon

As an application operator, I want to prune completed receipts only after clients can no longer legitimately retry them so that storage is bounded without reopening recent operations.

**Status:** Operator
**Access:** Host scheduler/operator with a supported better-sqlite3 or PostgreSQL connection and authority to choose retention.
**Entry:** `requestDeduplicator.pruneReceipts(client, { olderThan })`; no package scheduler or Ace pruning command is provided.
**Documentation:** [Pruning contract](../README.md#contracts).
**Source:** [pruneReceipts](../src/receipts.ts#L908).
**Coverage:** [Prune tests](../tests/prune.spec.ts).

## Acceptance criteria

- `olderThan` is a required JavaScript `Date` supplied by the host. No retention default exists; choose it based on the maximum client retry horizon.
- Only completed receipts last updated strictly before the cutoff are deleted. Retention starts at completion. For a UTC year above 9999, all completed receipts qualify. A cutoff before year zero removes none. See the [retention and cutoff boundary tests](../tests/identity.spec.ts#L310-L373). Pending and equal-cutoff rows remain. A confirmed orphan has a [separate targeted recovery action](US-GUARD-07-recover-pending-receipt.md).
- The caller supplies a supported connection client. A transaction client is rejected before deletion.
- Pruning deletes in batches of up to 1,000 receipts. Each batch owns its transaction, takes the SQLite writer lock or PostgreSQL receipt table lock, verifies the schema and checks that the transaction is still open before and after deleting. A short timer pause between batches lets other work and other writers take the lock. It does not promote schema verification into the committed-schema cache.
- SQLite finishes on a short batch. PostgreSQL checks for remaining eligible receipts after a short batch and reports `E_RECEIPT_SCHEMA` if two successive batches delete nothing while eligible rows remain. The method returns the total deleted-row count after the last batch commits. A later call using a deleted identity executes fresh and can apply the operation again.
- A failure in a later batch rejects the call and leaves earlier batches deleted. Those receipts were eligible for the same cutoff, so calling again deletes the remainder.
- Invalid dates, incompatible schemas, lost transactions and database errors reject the call. The host owns the schedule and retention cutoff.

## User flow

```mermaid
flowchart TD
    A["Operator selects cutoff beyond client retry horizon"] --> B["Scheduled host calls pruneReceipts"]
    B --> C{"Pruning commits?"}
    C -->|No| D["Observe failure, correct, and run again for the remaining receipts"]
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
    P --> E
    D --> E["Delete up to 1,000 matching receipts"]
    E --> F["Check the transaction and commit the batch"]
    F --> H{"More rows remain or batch is full?"}
    H -->|Yes| W["Pause, then start the next batch"]
    W --> T
    H -->|No| N["Return the total deleted-row count"]
    H -->|Persistent PostgreSQL zero progress| R
    T -->|Opening transaction fails| X2["Propagate transaction startup error"]
    T -->|Binding fails| R
    L -->|Error| R["Reject after Lucid attempts rollback"]
    G -->|No| R
    E -->|Error| R
    F -->|Error| R
```

**Code references:** [pruneReceipts](../src/receipts.ts#L908), [PruneOptions](../src/types.ts#L149), [pruning tests](../tests/prune.spec.ts).
