# US-GUARD-03 — Reauthorise access before replaying a result

As an operation caller, I want request deduplication to check current access before returning a saved result so that a retry does not disclose data after permissions change.

**Status:** Current.
**Access:** `authorizeAccess` runs for fresh and replay calls after input and schema validation, savepoint creation and a liveness check. Each operation defines `authorizeReplay` for completed matching replays or attests that `authorizeAccess` covers the entire result.
**Entry:** Call `requestDeduplicator.execute` or `requestDeduplicator.executeIn` using the original operation namespace and identity.
**Documentation:** [Replay visibility](../README.md#replay-visibility)
**Source:** [`#reserveAndRun`](../src/receipts.ts)
**Coverage:** [`tests/replay_visibility.spec.ts`](../tests/replay_visibility.spec.ts), [`tests/optional_authorization_callbacks.spec.ts`](../tests/optional_authorization_callbacks.spec.ts), [`tests/identity.spec.ts`](../tests/identity.spec.ts)

## Acceptance criteria

- Both entry points require exactly one policy. Select `replayVisibility: 'covered-by-access'` if passing `authorizeAccess` covers the entire result, or define `authorizeReplay` for more specific checks. Providing both, neither, or an invalid policy raises `InvalidArgumentsException` before an operation callback runs. Both entry points capture the policy before calling `authorizeAccess`.
- Live access runs inside the savepoint before reservation. Input snapshot, transaction binding, writer lock and schema checks, or opening the savepoint can fail before access. Denial prevents receipt lookup and triggers attempted rollback of callback writes within the savepoint.
- Within the operation and actor namespace, replay requires a completed receipt with both identity values and the hash of scope and payload matching. An identity conflict, pending receipt or unknown stored state fails before replay authorisation; an unknown state raises `errors.E_RECEIPT_CORRUPT`. An actor using the same client IDs has a separate namespace. If reservation skips the insert and finds no receipt in that namespace by either ID, the operation raises `E_RECEIPT_SCHEMA`. See [US-GUARD-04](US-GUARD-04-operate-receipts.md) for corrective migration guidance.
- The stored result must be readable JSON within the [configured byte limit](../README.md#receipt-limits). The callback receives the transaction context, a separate parsed copy of the stored result, and the frozen matched `{ commandId, requestKey }`. Editing the copy alone leaves the original unchanged.
- Under `covered-by-access`, the result is the original stored value. The callback can return `undefined` to allow that value, return `{ action: 'redact', result: replacement }` to return a replacement, or throw to deny. The replacement must satisfy the operation’s `Result` type and the package's canonical JSON depth and byte limits.
- A successful replay returns `{ replayed: true, result }` after settlement and savepoint and frame release. Managed `execute` commits before returning. An `executeIn` result stays provisional until the host commits. Redaction applies only to that response and the receipt keeps its original result. A failure during replay triggers savepoint cleanup attempts, which can fail. Fresh-only parsing, execute authorisation, and work are skipped. The opaque fresh authorisation is unread.

## User flow

```mermaid
flowchart TD
    A["Caller retries an earlier operation"] --> B{"Setup and current access checks pass?"}
    B -->|No| C["Reject before receipt lookup"]
    B -->|Yes| E{"Reservation outcome?"}
    E -->|Fresh reservation| N["Continue through the fresh operation path"]
    E -->|SQL error, conflict or in progress| F["Reject the request"]
    E -->|Insert skipped without a scoped receipt| S["Report schema error for operator correction (US-GUARD-04)"]
    E -->|Completed match| G{"Can the stored response be returned?"}
    G -->|Unreadable, too large, denied or invalid callback result| H["Reject and attempt savepoint cleanup"]
    G -->|Allowed| I["Prepare the original result"]
    G -->|Redacted| J["Prepare the replacement for this response"]
    I --> K{"Operation settles and releases the savepoint?"}
    J --> K
    K -->|No| H
    K -->|Yes, managed call| M{"Managed commit succeeds?"}
    M -->|Yes| P["Return the replay result"]
    M -->|No| R["Reject after Lucid attempts rollback"]
    K -->|Yes, host transaction| Q["Return a provisional replay result for the host to commit or roll back"]
```

## Code flow

The [managed transaction path](US-GUARD-01-execute-command.md#code-flow) and the [host transaction path](US-GUARD-02-compose-transaction.md#code-flow) capture the replay policy before calling the live access check. The replay branch below starts in the operation savepoint.

```mermaid
flowchart TD
    A["#runClaimed checks liveness and calls authorizeAccess in the savepoint"] -->|Liveness error or denial| Z
    A -->|Allowed| R["#reserveAndRun attempts to insert a pending receipt"]
    R -->|Inserted| N["Continue through the fresh operation path"]
    R -->|Insert skipped| C["Look up a receipt within the namespace by command ID or request key"]
    R -->|Insert fails| Z
    C -->|No scoped receipt| V["E_RECEIPT_SCHEMA; operator corrects storage (US-GUARD-04)"]
    V --> Z
    C -->|Lookup fails, identity or hash conflicts, pending or corrupt state| Z
    C -->|Completed match| S["parseStoredResult checks the byte limit and parses JSON"]
    S -->|Invalid stored result| Z
    S -->|Covered by access| O["Use original stored result"]
    S -->|Replay callback configured| P["Call authorizeReplay with context, a separate result copy and matched identity"]
    P -->|Throws or returns an invalid shape| Z
    P -->|Returns undefined| O
    P -->|Returns redaction| Q["Validate and serialise the replacement, then parse it"]
    Q -->|Invalid replacement| Z
    O --> T["Prepare replayed=true outcome with receipt intact"]
    Q -->|Valid replacement| T
    T --> U["#assertSettled, then RELEASE SAVEPOINT"]
    U -->|Settlement or release fails| Z
    U -->|Success| V2["Confirm release and check liveness"]
    V2 -->|Live| F["Release frame"]
    V2 -->|Lost after release| Z
    F -->|execute| M["Lucid commits the managed transaction before execute returns"]
    M -->|Commit succeeds| X["Return replay result"]
    M -->|Commit fails| L["Lucid attempts rollback; managed transaction rejects"]
    F -->|executeIn| H["Return provisional result to host transaction owner"]
    Z["Abort and await children; clean up if the savepoint may remain open; release frame"] -->|execute| L
    Z -->|executeIn| J["Reject; host owns the outer transaction"]
```

**Code references:** [Fresh operation flow](US-GUARD-01-execute-command.md#code-flow), [host transaction flow](US-GUARD-02-compose-transaction.md#code-flow), [policy type](../src/types.ts#L48), [reservation and replay](../src/receipts.ts#L490), [receipt schema and corrective migration](US-GUARD-04-operate-receipts.md).
