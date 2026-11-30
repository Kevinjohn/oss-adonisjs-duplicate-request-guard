# US-GUARD-03 — Reauthorise access before replaying a result

As an operation caller, I want request deduplication to check current access before returning a saved result so that a retry does not disclose data after permissions change.

**Status:** Current.
**Access:** `authorizeAccess` runs for fresh and replay calls after initial payload validation; optional `authorizeReplay` runs on completed matching replay. Omission permits replay after access authorisation callback passes.
**Entry:** Call `requestDeduplicator.execute` or `requestDeduplicator.executeIn` using the original operation namespace and identity.
**Documentation:** [README operation authorisation callback order](../README.md#usage)
**Source:** [`#reserveAndRun`](../src/receipts.ts)
**Coverage:** [`tests/optional_authorization_callbacks.spec.ts`](../tests/optional_authorization_callbacks.spec.ts), [`tests/identity.spec.ts`](../tests/identity.spec.ts)

## Acceptance criteria

- Access denial occurs before reservation and does not expose or change a receipt.
- The saved result must satisfy the [configured byte limit](../README.md#receipt-limits) before `authorizeReplay` runs. The result is returned after that callback succeeds, or after validation if it is omitted. Refusal leaves the completed receipt available.
- `parseAuthorization` and `authorizeExecute` apply only to a fresh reservation; they are not rerun during replay.
- Another actor using the same client IDs is in a separate namespace and learns nothing about the first actor’s result.

- The optional replay callback receives the current operation context and a separate parsed copy of the stored result. Mutating that copy does not change the result returned to the caller. When the callback is omitted, successful current access suffices. The opaque fresh authorisation is never read on the replay branch. See [optional authorisation callback combinations](../tests/optional_authorization_callbacks.spec.ts) and the [replay branch](../src/receipts.ts#L429).

## User flow

```mermaid
flowchart TD
    A["Caller retries an earlier operation"] --> V{"Identity and payload valid?"}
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
    R -->|Yes| F{"Replay authorisation callback allows or is omitted?"}
    F -->|No| G["Refuse; preserve receipt"]
    F -->|Yes| H["Return original result"]
```

## Code flow

Scope: package operation path; caller authentication, HTTP response shaping, and external side effects remain host-owned.

```mermaid
flowchart TD
    A["execute or executeIn captures identity and hashes the frozen payload snapshot"] --> V["#runClaimed binds live driver, takes writer lock and verifies receipt indexes"]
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
    R --> G["authorizeReplay(context, separately parsed result), if provided"]
    G -->|Throws| Z
    G --> H["Return the separately parsed caller result with replayed=true"]
    H --> T["assertSettled; release savepoint; return outcome to owner"]
    T -->|Error| Z
    T -->|Success on execute| O["Lucid commits and returns outcome, or propagates a commit error"]
    T -->|Success on executeIn| P["Return provisional outcome to host transaction owner"]
```

**Code references:** [fresh operation flow](US-GUARD-01-execute-command.md#code-flow), [authorisation callback order](../README.md#usage), [replay branch](../src/receipts.ts#L449), [namespace construction](../src/receipts.ts#L195), [refusal rollback](../src/receipts.ts#L409).
