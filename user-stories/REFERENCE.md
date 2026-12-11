# Reference

See the [reviewed source revision](README.md) for the catalogue baseline. Test and example links identify evidence for the stated behaviours.

## Actors and boundaries

- **operation caller**: host application code that has already authenticated an actor and scope, constructs an `Operation`, passes the client's `commandId` and `requestKey`, and maps package errors to a response. The package provides no UI or routes.
- **Operation callbacks.** The transactional authorisation callbacks receive `{ actorId, scopeId, payload, trx }` with a frozen canonical JSON payload snapshot. `authorizeAccess` runs after input and schema validation, before reservation. Both entry points require exactly one [replay policy](../README.md#replay-visibility). A completed matching receipt with readable JSON within the result limit can return its original value under `replayVisibility: 'covered-by-access'`. With `authorizeReplay`, the callback also receives a separate parsed result and the frozen matched request identity. `parseAuthorization` runs synchronously on fresh reservations and receives only the client's opaque `authorization`. `authorizeExecute` and `work` run on fresh reservations and also receive the parsed authorisation. Transactional callbacks must use the supplied transaction for database work and be safe to rerun when the owner retries its callback.
- **Transaction owner**: either `requestDeduplicator.execute`, which opens one transaction without retrying, or the host using `executeIn` in its existing transaction. Account Kit is one optional host integration.
- **Operator**: configures the receipt migration and database connection, can [check connections at startup](US-GUARD-08-check-connection.md), chooses receipt retention and [investigates confirmed orphaned pending receipts](US-GUARD-07-recover-pending-receipt.md).

## Shared source map

- The shared `requestDeduplicator` instance exposes the `execute`, `executeIn`, `assertSupportedConnection`, `pruneReceipts`, and `recoverPendingReceipt` instance methods.
- Public exports and error symbols: [`index.ts`](../index.ts).
- Operation/context/identity/result types: [`src/types.ts`](../src/types.ts).
- Reservation, execution, replay, pruning and recovery: [`src/receipts.ts`](../src/receipts.ts). Open operations use the [frame tracker](../src/operation_frame_tracker.ts). Connection ownership uses the [connection watcher](../src/connection_watcher.ts), its [PostgreSQL implementation](../src/postgres_connection_watcher.ts) and the [SQLite writer tracker](../src/writer_tracker.ts).
- Receipt schema and table resolution: [SQLite](../src/receipt_schema.ts) and [PostgreSQL](../src/postgres_receipt_schema.ts). SQLite checks its schema under a writer lock. PostgreSQL verifies the qualified permanent table and its unique indexes inside the operation savepoint, then checks relation identity and inheritance again after `authorizeAccess`.
- Migration setup: [`configure.ts`](../configure.ts), [`stubs/make/migration/create_request_receipts_table.stub`](../stubs/make/migration/create_request_receipts_table.stub).
- Detailed contracts and host integration examples: [README](../README.md), [transaction guide](../docs/guide/transactions.md) and [operation contract](../docs/reference/operation-contract.md). Library consumers supply their own routes and response mapping.
- Test evidence: [SQLite execution](../tests/execute.spec.ts), [live PostgreSQL](../tests/postgres.spec.ts), [nesting](../tests/nesting.spec.ts), [rollback](../tests/rollback.spec.ts), [pruning](../tests/prune.spec.ts) and [pending receipt recovery](../tests/recover_pending_receipt.spec.ts).

For retry decisions distinguish an [identity conflict](../tests/identity.spec.ts) or [invalid JSON value](../tests/values.spec.ts), [transaction ownership and pending receipts](../tests/owners.spec.ts), and [transaction loss](../tests/lost_transaction.spec.ts). Match the `code` or use `instanceof errors.E_<CODE>` for the corresponding [exception](../src/errors.ts).

## Canonical JSON depth

The serializer starts at depth 0 and refuses any value at depth 33 or deeper. Payloads start at depth 1 to match the receipt hash wrapper, which contains both the payload and the scope string. Results start at depth 0. An over-depth payload raises `E_INVALID_COMMAND_VALUE` before authorisation. An over-depth result raises `E_INVALID_COMMAND_RESULT` inside the operation savepoint. [Canonical serializer](../src/canonical_json.ts) · [Receipt limits](../README.md#receipt-limits)

The optional `ReceiptLimits` on `execute` and `executeIn` sets byte bounds for identity data, the canonical payload and both fresh and stored results. See [Receipt limits](../README.md#receipt-limits) for the limit names and defaults. [Input snapshot, replay and completion](../src/receipts.ts)

## Availability

`Current` describes callable source under the stated Lucid, database and transaction conditions, not runtime verification. The package does not expose UI controls. A receipt namespace is the JSON tuple of operation name and actor. Either command ID or request key can find a receipt; both and the hash of scope and payload must match for replay. A fresh outcome returns the original work value with `replayed: false`. An allowed replay returns the stored value or a valid replacement with `replayed: true`. The replay branch keeps the original stored result.

## Availability definitions

- **Current:** callable under the stated connection, configuration and transaction conditions; not a test result.
- **Hidden:** implementation remains but its ordinary entry or trigger is unavailable.
- **Removed:** historical capability has no current product entry.
- **Demo:** available only in a named demo context.
- **Operator:** installation or maintenance outside ordinary application requests.
- **Planned:** agreed target without an ordinary implemented journey.

See the [portable template](TEMPLATE.md) for writing and diagram maintenance rules.
