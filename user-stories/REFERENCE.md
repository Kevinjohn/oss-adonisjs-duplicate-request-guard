# Reference

Package source baseline `43175a690a75b2a9dab85a2cf736b3bb41a409cd` (0.5.0). Tests and examples are excluded from source reconciliation.

The audit changes to execution, transaction composition, replay and receipt storage (US-GUARD-01 through US-GUARD-04) were checked at `c9890ef6e1f8ab83492427878cef6af0e5a80edf`.

The replay policy and its application in both entry points (US-GUARD-01 through US-GUARD-03) were reconciled with merged source at `d9b5f7741b16acbd6589833eb54a88e6e0c71655`.

## Actors and boundaries

- **operation caller**: host application code that has already authenticated an actor and scope, constructs an `Operation`, passes the client's `commandId` and `requestKey`, and maps package errors to a response. The package provides no UI or routes.
- **Operation callbacks.** The transactional authorisation callbacks receive `{ actorId, scopeId, payload, trx }` with a frozen canonical JSON payload snapshot. `authorizeAccess` runs after input and schema validation, before reservation. Both entry points require exactly one [replay policy](../README.md#replay-visibility). A completed matching receipt with readable JSON within the result limit can return its original value under `replayVisibility: 'covered-by-access'`. With `authorizeReplay`, the callback also receives a separate parsed result and the frozen matched request identity. `parseAuthorization` runs synchronously on fresh reservations and receives only the client's opaque `authorization`. `authorizeExecute` and `work` run on fresh reservations and also receive the parsed authorisation. Transactional callbacks must use the supplied transaction for database work and be safe to rerun when the owner retries its callback.
- **Transaction owner**: either `requestDeduplicator.execute`, which owns one transaction and does not retry, or the host/Account Kit using `executeIn` in its existing transaction.
- **Operator**: configures the receipts migration and SQLite connection/pool and chooses receipt retention.

## Shared source map

- The shared `requestDeduplicator` instance exposes `execute`, `executeIn`, `assertSupportedConnection`, and `pruneReceipts`; these are instance methods, not standalone root exports.
- Public exports and error symbols: [`index.ts`](../index.ts).
- Operation/context/identity/result types: [`src/types.ts`](../src/types.ts).
- Reservation, execution, replay and pruning: [`src/receipts.ts`](../src/receipts.ts). Open operations, lost transactions and writer ownership use [the frame tracker](../src/operation_frame_tracker.ts), [the connection watcher](../src/connection_watcher.ts) and [the writer registry](../src/writer_registry.ts).
- Migration setup: [`configure.ts`](../configure.ts), [`stubs/make/migration/create_request_receipts_table.stub`](../stubs/make/migration/create_request_receipts_table.stub).
- Detailed contracts and host integration examples: [README](../README.md). There is no user-facing guide or built-in route.
- Test evidence: [`tests/execute.spec.ts`](../tests/execute.spec.ts), [`tests/rollback.spec.ts`](../tests/rollback.spec.ts), [`tests/nesting.spec.ts`](../tests/nesting.spec.ts), [`tests/connections.spec.ts`](../tests/connections.spec.ts), [`tests/prune.spec.ts`](../tests/prune.spec.ts).

For retry decisions distinguish an [identity conflict](../tests/identity.spec.ts) or [invalid JSON value](../tests/values.spec.ts), [transaction ownership and pending receipts](../tests/owners.spec.ts), and [transaction loss](../tests/lost_transaction.spec.ts). Match the `code` or use `instanceof errors.E_<CODE>` for the corresponding [exception](../src/errors.ts).

## Canonical JSON depth

The serializer starts at depth 0 and refuses any value at depth 33 or deeper. Payloads start at depth 1 to match the receipt hash wrapper, which contains both the payload and the scope string. Results start at depth 0. An over-depth payload raises `E_INVALID_COMMAND_VALUE` before authorisation. An over-depth result raises `E_INVALID_COMMAND_RESULT` inside the operation savepoint. [Canonical serializer](../src/canonical_json.ts) · [Receipt limits](../README.md#receipt-limits)

The optional `ReceiptLimits` on `execute` and `executeIn` sets byte bounds for identity data, the canonical payload and both fresh and stored results. See [Receipt limits](../README.md#receipt-limits) for the limit names and defaults. [Input snapshot, replay and completion](../src/receipts.ts)

## Availability

`Current` describes callable source under the stated Lucid/better-sqlite3 and transaction conditions, not runtime verification. The package does not expose UI controls. A receipt namespace is the JSON tuple of operation name and actor. Either command ID or request key can find a receipt; both and the hash of scope and payload must match for replay. A fresh outcome returns the original work value with `replayed: false`. An allowed replay returns the stored value or a valid replacement with `replayed: true`. The replay branch keeps the original stored result.

## Availability definitions

- **Current:** callable under the stated connection, configuration and transaction conditions; not a test result.
- **Hidden:** implementation remains but its ordinary entry or trigger is unavailable.
- **Removed:** historical capability has no current product entry.
- **Demo:** available only in a named demo context.
- **Operator:** installation or maintenance outside ordinary application requests.
- **Planned:** agreed target without an ordinary implemented journey.

No runtime application journey was exercised for this documentation change. See the [portable template](TEMPLATE.md) for writing and diagram maintenance rules.
