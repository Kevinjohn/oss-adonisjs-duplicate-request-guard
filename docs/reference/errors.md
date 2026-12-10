# Errors

The package root directly exports several code-named constructors; all package exception constructors
are available through its `errors` namespace. For example, `E_DUPLICATE_REQUEST_CONFLICT` and
`errors.DuplicateRequestConflictException` refer to the same constructor. `E_RECEIPT_CORRUPT` and
`E_INVALID_OPERATION_FRAME_TRANSITION` are available through `errors`.

| Code                                         | When it is raised                                                                              |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `E_DUPLICATE_REQUEST_CONFLICT` (409)         | Reusing either identifier conflicts when its paired identifier, scope or payload hash differs. |
| `E_DUPLICATE_REQUEST_IN_PROGRESS` (409)      | A matching receipt is still pending, including re-entry during a callback.                     |
| `E_INVALID_COMMAND_VALUE` (400)              | Client identity or payload is malformed or exceeds its configured limit.                       |
| `E_INVALID_COMMAND_RESULT`                   | A work result or replay redaction is not plain JSON.                                           |
| `E_CONCURRENT_OPERATION`                     | Concurrent sibling operations share a transaction.                                             |
| `E_UNAWAITED_NESTED_OPERATION`               | A nested operation was not awaited or an aborted operation reaches another checkpoint.         |
| `E_RECEIPT_SCHEMA`                           | The receipt table or its required unique indexes are missing or incompatible.                  |
| `E_RECEIPT_CORRUPT` (500)                    | A matched stored receipt contains an unknown lifecycle state.                                  |
| `E_RECEIPT_NOT_PENDING`                      | Receipt completion did not match exactly one pending receipt.                                  |
| `E_TRANSACTION_LOST` (500)                   | The host transaction ended or was replaced underneath its Lucid client.                        |
| `E_INVALID_OPERATION_FRAME_TRANSITION` (500) | An internal operation lifecycle transition is invalid.                                         |
| `InvalidArgumentsException` (500)            | Host-supplied identity/limits/policy are invalid, or a method receives the wrong client kind.  |
| `RuntimeException`                           | The connection uses an unsupported dialect or pool configuration.                              |

`E_RECEIPT_NOT_PENDING` reports “Command could not be completed”. Set
`NODE_DEBUG=request-deduplication:receipts` to log whether completion matched zero or multiple
pending rows. For a count above one, the diagnostic reports `updatedRowCount: 2`.

Underlying Lucid, SQLite and host callback errors propagate. `executeIn` leaves the outer transaction
under host control after a failure; decide whether it remains usable or should be rolled back. See
[transactions and retries](../guide/transactions.md) and the [API overview](api-overview.md).
