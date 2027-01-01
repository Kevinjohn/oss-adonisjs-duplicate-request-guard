# Request Deduplication for AdonisJS

[![coverage](https://codecov.io/gh/Kevinjohn/oss-adonisjs-duplicate-request-guard/branch/main/graph/badge.svg)](https://app.codecov.io/gh/Kevinjohn/oss-adonisjs-duplicate-request-guard)
[![checks](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/actions/workflows/checks.yml/badge.svg?branch=main)](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/actions/workflows/checks.yml)
[![Node.js 24.11.1+](https://img.shields.io/badge/node-%3E%3D24.11.1-339933)](package.json)
[![AdonisJS 7](https://img.shields.io/badge/AdonisJS-7-5a45ff)](https://adonisjs.com)

> Pre-release (`0.12.0`). Package name: `@kevinjohn/adonisjs-request-deduplication`. Installed from
> GitHub releases; not published to npm.

Transactional request deduplication (idempotency) for AdonisJS 7 and Lucid 22 on SQLite and PostgreSQL: run a
mutating request once, and replay the result under the operation's visibility policy when a
double-click or network retry sends the same request again.

[Searchable documentation](https://kevinjohn.github.io/oss-adonisjs-duplicate-request-guard/) ·
[Documentation on GitHub](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/blob/main/docs/README.md)

Most idempotency middleware stores keys in Redis or a separate table outside the database
transaction — which leaves a gap where the write commits but the receipt does not (or vice versa).
This package reserves and completes each receipt inside the same database transaction as your
application writes, so failed work leaves no receipt behind and retries run cleanly.

## Why use it

- **Atomic with your writes.** Receipt reservation (via unique index) and completion run in the same
  Lucid transaction and savepoint as `work`.
- **Composes with existing transactions.** Use `execute()` when the package owns the transaction, or
  `executeIn(trx, ...)` inside an outer transaction (such as Account Kit's `withCurrent`).
- **Explicit replay visibility.** Each operation chooses one replay policy. The guard checks
  current access before reservation once input and receipt schema validation pass, the savepoint
  opens, and the operation passes its liveness check. The optional `parseAuthorization` and
  `authorizeExecute` callbacks run only on fresh execution.
- **Scoped per actor and operation.** A reused `commandId` or `requestKey` finds a receipt in the
  namespace for that actor and operation name. The hash covers `scopeId` and the payload, so changing
  the scope or payload while reusing either identifier conflicts.
- **Strict JSON contract.** Plain JSON payloads and results are validated before commit; reusing an
  identity with a different payload throws `E_DUPLICATE_REQUEST_CONFLICT` (409).

## Install

Requires Node.js 24.11.1+, AdonisJS 7 and Lucid 22. Use `better-sqlite3` with `pool.max: 1`, or
`pg` with PostgreSQL 16 and standard pooling. The commands below install v0.12.0. Ace configure
requires `@adonisjs/assembler ^8.0.0`
as a host dev dependency
([0.12.0 release notes](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/releases/tag/v0.12.0)):

```sh
pnpm add https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/releases/download/v0.12.0/kevinjohn-adonisjs-request-deduplication-0.12.0.tgz
node ace configure @kevinjohn/adonisjs-request-deduplication
```

`configure` publishes the receipts migration to `app.migrationsPath()`, which defaults to
`database/migrations`. If the Lucid connection sets `migrations.paths`, include the publication
directory there or move the migration into one of those paths. Then run `node ace migration:run`.
The receipt table must have full unique indexes on `(operation, command_id)` and
`(operation, request_key)`. SQLite indexes use BINARY collation; PostgreSQL indexes must use
deterministic column collations with standard btree equality. If either is missing or incompatible,
execution throws `E_RECEIPT_SCHEMA` before calling `authorizeAccess`.

For `0.3.1` and earlier under the old package name, see the
[v0.3.1 README](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/blob/v0.3.1/README.md).

## Receipt limits

Identity fields (`commandId`, `requestKey`, `actorId`, `scopeId`, the operation name, and the
encoded operation/actor tuple) each allow up to 1,024 UTF-8 bytes by default. A client
`commandId` or `requestKey` that is not well-formed text within the limit, and a payload that is
not plain JSON within its limit, throw `E_INVALID_COMMAND_VALUE` (400). The host supplies the
actor, scope and operation name, so a value there that is not text within the limit throws
`InvalidArgumentsException` (500). Canonical JSON payloads and results each allow up to
65,536 UTF-8 bytes. The host can pass `ReceiptLimits` as the fourth argument to `execute` or
`executeIn`. Each override must be a positive safe integer. Use consistent limits across retries.

Identity and payload limits apply before the guard accesses the receipt table. An oversized fresh
result rolls back both the receipt and work. An oversized stored result fails replay before
`authorizeReplay` and leaves the receipt available for a retry with a sufficient result limit.
Redacted results must fit the same result limit.

## Usage

This example uses an application-generated UUID as `notes.id` on either database.

```ts
import { randomUUID } from 'node:crypto'
import db from '@adonisjs/lucid/services/db'
import { requestDeduplicator, type Operation } from '@kevinjohn/adonisjs-request-deduplication'

const createNote: Operation<{ body: string }, undefined, { noteId: string }> = {
  name: 'notes.create',
  replayVisibility: 'covered-by-access',
  authorizeAccess: async ({ trx, actorId }) => {
    const user = await trx.from('users').where('id', actorId).first()
    if (!user) throw new Error('User no longer exists')
  },
  work: async ({ trx, actorId, payload }) => {
    const noteId = randomUUID()
    await trx.table('notes').insert({ id: noteId, user_id: actorId, body: payload.body })
    return { noteId }
  },
}

// Derive actorId/scopeId server-side; the client resends commandId + requestKey on retry.
const input = {
  actorId,
  scopeId: actorId,
  payload: { body },
  requestIdentity: { commandId, requestKey },
}
const limits = { maxPayloadBytes: 16_384, maxResultBytes: 16_384 }
return requestDeduplicator.execute(db.connection(), createNote, input, limits)
```

The first call returns `{ result: { noteId }, replayed: false }`. The example assumes an actor
with access to their own notes can still read any note ID returned by this operation. With access
still allowed, a retry with the same identity, scope and payload returns
`{ result: { noteId }, replayed: true }` without inserting a second row.
After `authorizeAccess`, the guard attempts to reserve a receipt. A matching completed receipt
must contain readable JSON within the result byte limit before the replay policy is applied.
A fresh reservation runs `parseAuthorization` and then `authorizeExecute` when configured,
followed by `work` and receipt completion.

## Replay visibility

Every `Operation` passed to `execute` or `executeIn` must select exactly one replay policy.
Providing both, neither, or an invalid policy throws `InvalidArgumentsException` before any
operation callback runs.

- Set `replayVisibility: 'covered-by-access'` if passing `authorizeAccess` means the actor can
  read the entire stored result now.
- Define `authorizeReplay(context, result, requestIdentity)` when object or field visibility needs
  a separate check. Use `context.trx` to read current permissions. The callback receives a copy
  of the stored result and the matched command ID and request key.

An `authorizeReplay` callback can complete without returning a value to allow the original
result, return `{ action: 'redact', result: replacement }` to return a replacement for this replay,
or throw the host's access exception to deny it. The replacement must match the operation's
`Result` type and satisfy the plain JSON and byte limits. The receipt retains its original result.

When upgrading an operation that previously omitted `authorizeReplay`, choose a policy based
on its current access checks. Existing `authorizeReplay(context, result)` callbacks can keep
their parameters and continue to allow by returning nothing or deny by throwing. Return values
other than a redaction or `undefined` now throw `InvalidArgumentsException`. The new policies use existing receipts. A compatible receipts
schema needs no new migration.

## Contracts

- **SQLite connections.** Use `better-sqlite3` with `pool.max: 1` and one registered Lucid
  writer per database file. Other SQLite drivers and larger SQLite pools throw
  `RuntimeException` before querying.
- **PostgreSQL connections.** Use `pg` with `READ COMMITTED` (the PostgreSQL default). Unique
  receipt indexes arbitrate concurrent requests across pooled connections. The guard checks the
  durable, qualified receipt table in the first non-temporary schema on the search path that
  contains it. Identity columns must be deterministic `text` or `varchar` with standard btree
  equality and enough capacity for the configured byte limit. Index keys use their columns'
  collations. The supplied migration uses bytewise `C`. PostgreSQL text and index size limits also
  apply when raising identity limits. The guard rejects U+0000 in the command ID, request key and
  scope ID before authorization. It JSON-escapes operation names and actor IDs in the namespace.
- **PostgreSQL receipt migrations.** Pause guarded traffic and receipt maintenance and drain open
  transactions before changing the receipt table, its inheritance or partitions, its schema name,
  or which receipt table the search path resolves. Resume after migration. PostgreSQL allows
  some of these DDL operations during ordinary writes, so the guard requires stable receipt
  storage while requests and maintenance run.
- **Frozen payload.** The guard takes a canonical JSON snapshot at dispatch. The hash and all
  callbacks use that snapshot, including its nested objects and arrays.
- **Database-only callbacks.** Authorisation callbacks and `work` may run again if the host
  retries its transaction. Use the supplied `trx` for database work. For email or webhook delivery,
  write an outbox row in `trx` and let a separate process deliver it.
- **Sequence work on the transaction.** Pass the active `trx` to `executeIn(trx, ...)` and await
  it before issuing any other query on that transaction. Input snapshot, transaction binding,
  schema checks, or opening the savepoint can fail before the access callback.
  Host queries issued after the savepoint opens and before it is released participate in that
  savepoint. If the operation fails, the guard attempts savepoint cleanup, which can itself fail.
  Concurrent siblings on one transaction or its nested clients (`trx.transaction()`) fail fast with
  `E_CONCURRENT_OPERATION`. Opening `trx.transaction()` is itself a query on `trx`: when it is
  refused, rolling that client back can undo the open operation's later writes, so await the
  operation first. Await nested calls inside their parent callback too.
- **Finish the host transaction.** An `executeIn` result is provisional. The host decides whether
  to commit the receipt and surrounding writes together or roll them back. If the operation
  rejects, the host decides whether to continue and commit a still-usable transaction or roll
  back. Stop querying if the transaction has ended.
- **Managed methods own their transactions.** `execute`, `pruneReceipts` and `recoverPendingReceipt`
  refuse a transaction client, including the one `db.connection()` returns under Lucid's global
  test transaction. In such a test, call `executeIn` inside the test's transaction, or isolate with
  `truncate()` or `migrate()`.
- **Check connections at boot.** Lost-transaction detection (`E_TRANSACTION_LOST`) observes what
  happens on a connection after its first check and validates the PostgreSQL transaction identity
  before authorization. Call
  `requestDeduplicator.assertSupportedConnection(db.connection())` in a preload for each
  connection, and again after reopening one. Otherwise the check runs at the first deduplicated
  call.
- **Prune old receipts.** Schedule `requestDeduplicator.pruneReceipts(db.connection(), { olderThan })`
  once clients will no longer retry. Pruning applies to completed receipts and commits each batch
  before pausing for other work. PostgreSQL deletes up to 1,000 rows per batch and reports
  `E_RECEIPT_SCHEMA` when consecutive batches delete nothing while eligible rows remain. SQLite
  selects up to 1,000 IDs per batch and can delete more rows when IDs repeat or are `NULL`. If a
  batch fails, earlier batches stay deleted.

### Recover an orphaned pending receipt

A pending receipt normally lives inside the operation's open transaction. A pending receipt
that remains after the transaction ends is an anomaly. For example, committing the host
transaction early can leave a pending receipt alongside application writes.

Pause traffic and jobs for the affected operation until its in-flight attempts have stopped.
Investigate the cause and reconcile any committed writes and external effects, including
outbox deliveries. Keep the receipt if running the operation again could duplicate an effect.
Once you have confirmed it is safe to permit a fresh execution, use the stored
`request_receipts.id` (the row UUID) with
`requestDeduplicator.recoverPendingReceipt(db.connection(), confirmedOrphanId)`.
The method owns its transaction and returns `true` if it deletes one pending row with a SQL
`NULL` result. It returns `false` if no eligible row is deleted. If multiple eligible rows
share the ID, it rolls back the deletions and raises `E_RECEIPT_SCHEMA`. After a successful
recovery, the next matching request can run the operation again.

## Errors

Import `errors` (or named constructors) from `@kevinjohn/adonisjs-request-deduplication`:
`E_DUPLICATE_REQUEST_CONFLICT` (409), `E_DUPLICATE_REQUEST_IN_PROGRESS` (409 for a matching
`pending` receipt, such as re-entry from an operation callback), `E_RECEIPT_RETRY` (409 when
PostgreSQL cannot settle a reservation after a competing receipt changes; retry with the same
identity), `E_INVALID_COMMAND_VALUE` (400), `E_CONCURRENT_OPERATION`, `E_UNAWAITED_NESTED_OPERATION`,
`E_INVALID_COMMAND_RESULT`, `E_RECEIPT_NOT_PENDING`, `E_RECEIPT_SCHEMA`, `E_TRANSACTION_LOST` (500).
The `errors` namespace also includes `E_RECEIPT_CORRUPT` (500) when a matching stored receipt
has an unknown lifecycle state and `E_INVALID_OPERATION_FRAME_TRANSITION` (500) for an internal
operation lifecycle error.

The 400 and 409 exceptions answer with their status, `Cache-Control: no-store` and
`{ errors: [{ code, message }] }`. When `ctx.i18n` exists, the message is translated under
`errors.<code>`. The 500 exceptions go to your HTTP exception handler, which can also catch the
others to render its own response.

`E_RECEIPT_NOT_PENDING` reports “Command could not be completed”. Set
`NODE_DEBUG=request-deduplication:receipts` to log whether completion matched zero or multiple
pending receipts. The diagnostic uses `updatedRowCount: 2` for any count above one.

## Where to go next

- **Documentation for main**: [guides and API overview](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/blob/main/docs/README.md).
- **User stories**: [user-stories/README.md](user-stories/README.md) — source-reviewed transaction
  boundaries, nested savepoints, replay authorisation and Mermaid diagrams.
- **Transaction guide**: [Compose operations in a transaction](user-stories/US-GUARD-02-compose-transaction.md)
  covers savepoint unwinding and aborted nested operations. The
  [tagged v0.5.0 guide](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/blob/v0.5.0/README.md#contracts)
  documents SQLite writer locking.
- **Runnable request deduplication example**: [API notes controller](https://github.com/Kevinjohn/oss-adonisjs-starter-examples/blob/v0.21.0/apps/api/app/controllers/notes_controller.ts)
  in [Starter Examples](https://github.com/Kevinjohn/oss-adonisjs-starter-examples).
- **Project files**: [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](.github/CONTRIBUTING.md),
  [SECURITY.md](.github/SECURITY.md).

## License

[MIT](LICENSE.md)
