# US-GUARD-03 — Reauthorise access before replaying a result

As an operation caller, I want request deduplication to check current access before returning a saved result so that a retry does not disclose data after permissions change.

**Status:** Current.
**Access:** `authorizeAccess` runs for fresh and replay calls after input and schema validation. Each operation defines `authorizeReplay` for completed matching replays or attests that `authorizeAccess` covers the entire result.
**Entry:** Call `requestDeduplicator.execute` or `requestDeduplicator.executeIn` using the original operation namespace and identity.
**Documentation:** [Replay visibility](../README.md#replay-visibility)
**Source:** [`#reserveAndRun`](../src/receipts.ts)
**Coverage:** [`tests/replay_visibility.spec.ts`](../tests/replay_visibility.spec.ts), [`tests/optional_authorization_callbacks.spec.ts`](../tests/optional_authorization_callbacks.spec.ts), [`tests/identity.spec.ts`](../tests/identity.spec.ts)

## Acceptance criteria

- The package refuses a missing or invalid replay policy before calling host code.
- Access denial occurs before reservation and does not expose or change a receipt.
- The saved result must satisfy the [configured byte limit](../README.md#receipt-limits) before `authorizeReplay` runs. With `replayVisibility: 'covered-by-access'`, successful access authorisation permits the original result.
- `authorizeReplay` receives the current transaction context, a separate copy of the stored result, and the matched request identity. Returning nothing permits the original result. Returning a valid redaction replaces the result for this replay. Throwing denies replay. The completed receipt retains its original result.
- `parseAuthorization` and `authorizeExecute` apply only to a fresh reservation; they are not rerun during replay.
- Another actor using the same client IDs is in a separate namespace and learns nothing about the first actor’s result.
- Editing the callback's copy alone leaves the original unchanged. The replay branch never reads the opaque fresh authorisation.

## User flow

```mermaid
flowchart TD
    A["Caller retries an earlier operation"] --> V{"Replay policy, identity and payload valid?"}
    V -->|No| X["Refuse invalid input"]
    V -->|Yes| B["Current access authorisation callback is checked"]
    B --> C{"Access allowed?"}
    C -->|No| D["Refuse without revealing saved result"]
    C -->|Yes| E{"Receipt state and identity?"}
    E -->|Conflict or pending| I["Refuse without returning a saved result"]
    E -->|Schema error| I
    E -->|No existing receipt| J["Fresh operation path; see US-GUARD-01"]
    E -->|Completed and matching| R{"Saved result passes validation?"}
    R -->|No| G
    R -->|Yes| F{"Replay policy outcome?"}
    F -->|Denied or invalid redaction| G["Refuse and preserve receipt"]
    F -->|Allowed or covered by access| H["Return original result"]
    F -->|Valid redaction| K["Return replacement and preserve receipt"]
```

## Code flow

Scope: package operation path; caller authentication, HTTP response shaping, and external side effects remain host-owned.

```mermaid
flowchart TD
    A["execute or executeIn validates replay policy and snapshots identity and payload"] --> V["#runClaimed binds live driver, takes writer lock and verifies receipt indexes"]
    V -->|Error| X["Reject before callback"]
    V --> S2["Open SAVEPOINT"]
    S2 -->|Fails| X
    S2 --> A2["Call authorizeAccess"]
    A2 -->|Denied| Z["Abort and await children; attempt rollback; rethrow"]
    A2 --> B["#reserveAndRun attempts INSERT pending receipt"]
    B -->|Insert errors| Z
    B -->|Insert succeeds| N["Fresh operation path; see US-GUARD-01"]
    B -->|Insert skipped| C["Find same namespace; verify command ID, request key and payload hash"]
    C -->|No matching row| S["E_RECEIPT_SCHEMA"]
    S --> Z
    C --> D{"Matches and completed?"}
    D -->|No| E["conflict or in-progress error"]
    E --> Z
    D -->|Yes| R["parseStoredResult checks size and parses value for the caller"]
    R -->|Refused| Z
    R --> G["Apply replay policy and validate any replacement"]
    G -->|Denied or invalid redaction| Z
    G --> H["Return original or redacted result with replayed=true"]
    H --> T["assertSettled; release savepoint; return outcome to owner"]
    T -->|Error| Z
    T -->|Success on execute| O["Lucid commits and returns outcome, or propagates a commit error"]
    T -->|Success on executeIn| P["Return provisional outcome to host transaction owner"]
```

**Code references:** [Fresh operation flow](US-GUARD-01-execute-command.md#code-flow), [replay policy](../README.md#replay-visibility), [receipt handling](../src/receipts.ts).
