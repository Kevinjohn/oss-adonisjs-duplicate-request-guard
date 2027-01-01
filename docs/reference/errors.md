# Errors

The package root directly exports several code-named constructors; all package exception constructors
are available through its `errors` namespace. For example, `E_DUPLICATE_REQUEST_CONFLICT` and
`errors.DuplicateRequestConflictException` refer to the same constructor. `E_RECEIPT_CORRUPT` and
`E_INVALID_OPERATION_FRAME_TRANSITION` are available through `errors`.

| Code                                         | When it is raised                                                                                                                   |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `E_DUPLICATE_REQUEST_CONFLICT` (409)         | Reusing either identifier conflicts when its paired identifier, scope or payload hash differs.                                      |
| `E_DUPLICATE_REQUEST_IN_PROGRESS` (409)      | A matching receipt is still pending, including re-entry during a callback.                                                          |
| `E_INVALID_COMMAND_VALUE` (400)              | Client identity or payload is malformed or exceeds its configured limit.                                                            |
| `E_INVALID_COMMAND_RESULT`                   | A fresh result or replay redaction is invalid JSON data or too large, or a stored result is unreadable or exceeds the limit.        |
| `E_CONCURRENT_OPERATION`                     | Concurrent sibling operations share a transaction.                                                                                  |
| `E_UNAWAITED_NESTED_OPERATION`               | A nested operation was not awaited or an aborted operation reaches another checkpoint.                                              |
| `E_RECEIPT_RETRY` (409)                      | A PostgreSQL reservation could not settle after concurrent receipt changes. Retry with the same identity.                           |
| `E_RECEIPT_SCHEMA`                           | The receipt table or its unique indexes are incompatible, recovery finds an ambiguous ID, or PostgreSQL prune cannot make progress. |
| `E_RECEIPT_CORRUPT` (500)                    | A matched stored receipt contains an unknown lifecycle state.                                                                       |
| `E_RECEIPT_NOT_PENDING`                      | Receipt completion did not match exactly one pending receipt.                                                                       |
| `E_TRANSACTION_LOST` (500)                   | The host transaction ended or was replaced underneath its Lucid client.                                                             |
| `E_INVALID_OPERATION_FRAME_TRANSITION` (500) | An internal operation lifecycle transition is invalid.                                                                              |
| `InvalidArgumentsException` (500)            | Host-supplied identity/limits/policy are invalid, or a method receives the wrong client kind.                                       |
| `RuntimeException`                           | The connection uses an unsupported dialect or pool configuration.                                                                   |

The 400 and 409 exceptions answer with their status, `Cache-Control: no-store` and
`{ errors: [{ code, message }] }`. When `ctx.i18n` exists, the message is translated under
`errors.<code>`. The 500 exceptions go to your HTTP exception handler, which can also catch the
others to render its own response.

`E_RECEIPT_NOT_PENDING` reports “Command could not be completed”. Set
`NODE_DEBUG=request-deduplication:receipts` to log whether completion matched zero or multiple
pending rows. For a count above one, the diagnostic reports `updatedRowCount: 2`.
See [diagnosing a receipt completion failure](../../user-stories/US-GUARD-09-diagnose-receipt-completion.md) for what the operator can observe.

Underlying Lucid, SQLite, PostgreSQL and host callback errors propagate. PostgreSQL reports
native SQLSTATEs, such as `25P02` for a failed transaction, `3B001` for a missing savepoint and
`40001` for a serialization failure. `executeIn` leaves the outer transaction
under host control after a failure; decide whether it remains usable or should be rolled back. See
[transactions and retries](../guide/transactions.md) and the [API overview](api-overview.md).
