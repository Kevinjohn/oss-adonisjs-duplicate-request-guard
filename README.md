# Request Deduplication for AdonisJS

[![checks](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/actions/workflows/checks.yml/badge.svg?branch=main)](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/actions/workflows/checks.yml)
[![Node.js 24+](https://img.shields.io/badge/node-%3E%3D24-339933)](package.json)
[![AdonisJS 7](https://img.shields.io/badge/AdonisJS-7-5a45ff)](https://adonisjs.com)

> Pre-release (`0.5.0`). Package name: `@kevinjohn/adonisjs-request-deduplication`. Installed from
> GitHub releases; not published to npm.

Transactional request deduplication (idempotency) for AdonisJS 7 and Lucid 22 on SQLite: run a
mutating request once, and return its original result when a double-click or network retry sends the
same request again.

Most idempotency middleware stores keys in Redis or a separate table outside the database
transaction — which leaves a gap where the write commits but the receipt does not (or vice versa).
This package reserves and completes each receipt inside the same SQLite transaction as your
application writes, so failed work leaves no receipt behind and retries run cleanly.

## Why use it

- **Atomic with your writes.** Receipt reservation (via unique index) and completion run in the same
  Lucid transaction and savepoint as `work`.
- **Composes with existing transactions.** Use `execute()` when the package owns the transaction, or
  `executeIn(trx, ...)` inside an outer transaction (such as Account Kit's `withCurrent`).
- **Separate fresh and replay authorisation.** `authorizeAccess` runs on every call; optional
  `authorizeReplay` re-checks visibility before returning a stored receipt, while
  `parseAuthorization` + `authorizeExecute` run only on fresh execution (for single-use proofs).
- **Scoped per actor.** `commandId` and `requestKey` are scoped to `(actorId, scopeId, operation)`,
  so one actor cannot probe or collide with another's receipts.
- **Strict JSON contract.** Plain JSON payloads and results are validated before commit; reusing an
  identity with a different payload throws `E_DUPLICATE_REQUEST_CONFLICT` (409).

## Install

Requires Node.js 24+, AdonisJS 7, Lucid 22 and a `better-sqlite3` connection configured with
`pool.max: 1`
([0.5.0 release notes](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/releases/tag/v0.5.0)):

```sh
pnpm add https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/releases/download/v0.5.0/kevinjohn-adonisjs-request-deduplication-0.5.0.tgz
node ace configure @kevinjohn/adonisjs-request-deduplication
node ace migration:run
```

`configure` publishes the receipts migration to `app.migrationsPath()`. (For `0.3.1` and earlier
under the old package name, see the
[v0.3.1 README](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/blob/v0.3.1/README.md).)

## Quick example

```ts
import db from '@adonisjs/lucid/services/db'
import { requestDeduplicator, type Operation } from '@kevinjohn/adonisjs-request-deduplication'

const createNote: Operation<{ body: string }, undefined, { noteId: number }> = {
  name: 'notes.create',
  authorizeAccess: async ({ trx, actorId }) => {
    const user = await trx.from('users').where('id', actorId).first()
    if (!user) throw new Error('User no longer exists')
  },
  work: async ({ trx, actorId, payload }) => {
    const [noteId] = await trx.table('notes').insert({ user_id: actorId, body: payload.body })
    return { noteId }
  },
}

// Derive actorId/scopeId server-side; the client resends commandId + requestKey on retry.
return requestDeduplicator.execute(db.connection(), createNote, {
  actorId,
  scopeId: actorId,
  payload: { body },
  requestIdentity: { commandId, requestKey },
})
```

The first call returns `{ result: { noteId }, replayed: false }`; a retry with the same identity,
scope and payload returns `{ result: { noteId }, replayed: true }` without inserting a second row.
Order of execution:
`authorizeAccess` → reserve → replay (`authorizeReplay`) or fresh (`parseAuthorization` →
`authorizeExecute` → `work` → complete).

## Key boundaries

- **`better-sqlite3` only, `pool.max: 1`.** Other dialects or multi-connection SQLite pools throw
  `RuntimeException` before querying.
- **Database writes only inside `work`.** If an email or webhook must survive retries, write an
  outbox row in `trx` and deliver it asynchronously.
- **One active operation at a time per transaction.** Always `await executeIn(...)`; concurrent
  siblings on one `trx` fail fast with `E_CONCURRENT_OPERATION`.
- **Prune old receipts.** Schedule `requestDeduplicator.pruneReceipts(db.connection(), { olderThan })`
  once clients will no longer retry.

## Errors

Import `errors` (or named constructors) from `@kevinjohn/adonisjs-request-deduplication`:
`E_DUPLICATE_REQUEST_CONFLICT` (409), `E_DUPLICATE_REQUEST_IN_PROGRESS` (409),
`E_INVALID_COMMAND_VALUE` (400), `E_CONCURRENT_OPERATION`, `E_UNAWAITED_NESTED_OPERATION`,
`E_INVALID_COMMAND_RESULT`, `E_RECEIPT_NOT_PENDING`, `E_RECEIPT_SCHEMA`, `E_TRANSACTION_LOST` (500).

## Where to go next

- **User stories**: [user-stories/README.md](user-stories/README.md) — source-reviewed transaction
  boundaries, nested savepoints, replay authorisation and Mermaid diagrams.
- **Design & contracts**: [DECISIONS.md](DECISIONS.md) — SQLite locking, savepoint unwinding and
  aborted nested operation guarantees.
- **Runnable example**: [API notes controller](https://github.com/Kevinjohn/oss-adonisjs-starter-examples/blob/v0.18.0/apps/api/app/controllers/notes_controller.ts)
  in [Starter Examples](https://github.com/Kevinjohn/oss-adonisjs-starter-examples).
- **Project files**: [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md),
  [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE.md)
