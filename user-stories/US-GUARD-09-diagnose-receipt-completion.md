# US-GUARD-09 — Diagnose a receipt completion failure

As an application operator, I want to inspect a bounded diagnostic when receipt completion fails so that I can investigate receipt state without exposing request identities in the error.

**Status:** Operator
**Access:** Host operator who can set the process environment and read the host's standard error output.
**Entry:** Start the host with `NODE_DEBUG=request-deduplication:receipts` set in its environment.
**Documentation:** [Receipt completion error](../docs/reference/errors.md#errors).
**Source:** [receipt debug channel](../src/debug.ts), [receipt completion](../src/receipts.ts#L204-L234), [completion error](../src/errors.ts#L138-L148).
**Coverage:** [Completion error contract](../tests/receipt_controls.spec.ts#L647), [missing or already completed receipts](../tests/owners.spec.ts#L128).

## Acceptance criteria

- `NODE_DEBUG` is unset by default. Set it to the exact channel name before starting the host; no package command or HTTP route is added. The host writes the diagnostic to standard error only when receipt completion affects other than one row.
- The ordinary operation error remains `E_RECEIPT_NOT_PENDING` (HTTP 500) with the fixed message `Command could not be completed`. It does not include the command identity.
- The diagnostic reports `code: E_RECEIPT_NOT_PENDING` and `updatedRowCount`. A value of `0` means no row matched the completion update; `2` means at least two matched, because counts above one are capped at two. It does not disclose the command ID, operation namespace or result. No diagnostic is emitted when exactly one row is completed.
- Completion matches the operation namespace and command ID and requires the stored state to be `pending`. SQLite compares the identity fields using BINARY collation and the state using the stored column collation. PostgreSQL uses the identity columns' collation and compares state exactly with `C` collation. Investigate the stored receipt and concurrent or host-written changes using the reported bucket; do not infer an exact duplicate count from `2`.
- After `work` returns, a liveness, result-validation or database-write failure can reject before the completion count is available. The mismatch diagnostic applies when the update returns a count other than one. The guard attempts savepoint cleanup if ownership allows. Lucid attempts outer rollback for `execute`. With `executeIn`, the host decides whether to commit a usable transaction or roll it back.

## User flow

```mermaid
flowchart TD
    A["Host reports the generic completion error"] --> B["Start the host with NODE_DEBUG=request-deduplication:receipts"]
    B --> C["Capture standard error when the failure recurs"]
    C --> D{"What count was logged?"}
    D -->|0| E["Inspect why no matching pending receipt was updated"]
    D -->|2| F["Inspect the receipt table for multiple matching rows"]
    D -->|No diagnostic| G["Check that the affected host process received NODE_DEBUG"]
    E --> H["Use the fixed error and receipt evidence to guide host investigation"]
    F --> H
    G --> H
```

## Code flow

Scope: fresh operation completion through its transaction failure boundary.

```mermaid
flowchart TD
    A["Fresh operation work returns a result"] --> V["#assertLive and serializeCanonicalJson validate the frame and result"]
    V -->|Live, valid result| B["completeReceipt updates by operation, command ID and pending state"]
    V -->|Failure| X["Reject without a completion count diagnostic"]
    B -->|Update fails| X
    B --> C{"Exactly one row updated?"}
    C -->|Yes| D["Return fresh outcome to #runClaimed for settlement, then owner handling"]
    C -->|No| E["debuglog emits code and count capped at 2 when NODE_DEBUG enables the channel"]
    E --> F["Throw E_RECEIPT_NOT_PENDING with fixed message"]
    F --> G["#runClaimed attempts savepoint cleanup when ownership allows"]
    X --> G
    G --> H{"Transaction owner?"}
    H -->|execute| I["Lucid attempts managed rollback and propagates failure"]
    H -->|executeIn| J["Host receives rejection and decides how to end its outer transaction"]
```

**Code references:** [debug channel](../src/debug.ts), [completion update and diagnostic](../src/receipts.ts#L204-L234), [fresh work and completion caller](../src/receipts.ts#L755-L776), [operation savepoint and rollback](../src/receipts.ts#L565-L640), [public transaction owners](../src/receipts.ts#L834-L905), [error type](../src/errors.ts#L138-L148).

See [US-GUARD-01](US-GUARD-01-execute-command.md#code-flow) for managed settlement and [US-GUARD-02](US-GUARD-02-compose-transaction.md#code-flow) for caller-owned outcomes.
