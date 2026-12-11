# Receipt lifecycle

The receipt is the durable identity record for one operation attempt. Version 0.11.0 supports
`better-sqlite3` with `pool.max: 1` and `pg` with PostgreSQL 16, standard pooling and `READ COMMITTED`.

## Receipt identity

A receipt is scoped by the host-selected operation name and actor ID. The client supplies a paired
`commandId` and `requestKey`. Unique indexes on `(operation, command_id)` and
`(operation, request_key)` ensure either identifier cannot be reused for a different request in that
operation namespace. The canonical payload hash also includes `scopeId`; changing scope or payload
while reusing an identity raises `E_DUPLICATE_REQUEST_CONFLICT`.

Input fields and receipt schema are checked before `authorizeAccess`. After a transaction is bound,
the guard takes the SQLite writer lock and checks the schema before opening a savepoint. On
PostgreSQL, the guard opens the savepoint first and locks and verifies the qualified receipt
table inside it. The guard checks liveness and current access, then rechecks the PostgreSQL
relation identity and inheritance before attempting a reservation.
The fresh path parses optional opaque authorization, calls `authorizeExecute` when configured,
runs `work`, validates and stores the JSON result, then releases the savepoint. A matching completed
receipt is read and validated before the replay visibility policy runs.

## Replay visibility

Choose exactly one policy on every operation:

- `replayVisibility: 'covered-by-access'` attests that `authorizeAccess` grants access to the whole
  stored result.
- `authorizeReplay(context, result, requestIdentity)` checks current, finer-grained permissions on
  each replay. Return nothing to allow the stored result, return `{ action: 'redact', result }` to
  return a replacement for this response, or throw the host's access exception to deny it.

The replay callback receives a copy of the stored result and the matched paired request identity.
A redaction must satisfy the operation's result type and plain-JSON byte limit; it does not replace
what is stored. The optional `parseAuthorization` and `authorizeExecute` callbacks run only when a
fresh reservation succeeds.

## Schema and transactions

The migration creates `request_receipts`, with full unique indexes on `(operation, command_id)` and
`(operation, request_key)`. SQLite indexes use BINARY collation. PostgreSQL requires durable
`text` or `varchar` identity columns with deterministic collation, standard btree equality and
capacity at least as large as `maxIdentityBytes`. Identity predicates and index keys use their
columns' collations. The migration supplies bytewise `C`. Missing columns, incompatible indexes
including deferrable indexes, or unlogged tables raise `E_RECEIPT_SCHEMA` before
`authorizeAccess`. Pause guarded traffic and receipt maintenance and drain open transactions
before changing the table, its structure, or its schema resolution.

`execute` owns its transaction and rejects a transaction client. `executeIn` requires the caller's
transaction, saves the operation within a savepoint and returns a provisional outcome. The caller
must commit or roll back the transaction. Pruning and orphan recovery also own their transactions
and reject a transaction client.

Use the supplied transaction for callbacks and await each operation before querying that transaction
again. Concurrent siblings and unawaited nested operations fail fast. Callback/database failures
surface; savepoint cleanup is attempted and a cleanup failure may be attached as the original error's
cause. A transaction that SQLite or PostgreSQL has ended or replaced raises `E_TRANSACTION_LOST` at a live checkpoint. PostgreSQL tracking also handles savepoint rollback batches and checks the owner transaction identity before authorizing a later operation.

## Limits and JSON

By default, each identity field, including the encoded operation/actor tuple, allows 1,024 UTF-8
bytes. Canonical JSON payloads and results each allow 65,536 bytes. Pass `ReceiptLimits` as the fourth
argument to `execute` or `executeIn` to choose positive safe integer overrides. Keep limits stable
across retries.

Malformed client identity or non-JSON payload values raise `E_INVALID_COMMAND_VALUE` (400). Invalid
host identity values raise `InvalidArgumentsException` (500). A fresh result that exceeds its limit
rolls back both work and receipt. An oversized stored result fails before replay authorization and
leaves the receipt available for a retry with a sufficient result limit.

## Retention and recovery

Schedule `requestDeduplicator.pruneReceipts(connection, { olderThan })` after clients can no longer
retry. PostgreSQL deletes up to 1,000 completed receipts per batch. SQLite selects up to 1,000 IDs
per batch and can delete more rows when eligible IDs repeat or are `NULL`. Each batch commits
before pausing for other work. On PostgreSQL, two consecutive batches that delete zero rows while
eligible rows remain raise `E_RECEIPT_SCHEMA`. If a batch fails, prior batches remain deleted.

A pending receipt that survives its transaction is anomalous. Pause traffic and jobs for its
operation, investigate committed writes and external effects, and reconcile them first. Keep the
receipt if rerunning could duplicate an effect. Once a fresh attempt is safe, pass the row UUID from
`request_receipts.id` to `recoverPendingReceipt(connection, id)`. It returns `true` when it removes a
pending row with a SQL `NULL` result and `false` when no eligible row is deleted. If more
than one eligible row shares the ID, the transaction rolls back and raises `E_RECEIPT_SCHEMA`.

See the [operation callback contract](operation-contract.md), [getting started guide](../guide/getting-started.md), [transaction guide](../guide/transactions.md),
[errors](errors.md) and [API overview](api-overview.md).
