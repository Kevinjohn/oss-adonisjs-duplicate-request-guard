# Getting started

Request Deduplication runs on Node.js 24+, AdonisJS 7 and Lucid 22. It currently supports a
`better-sqlite3` connection with `pool.max: 1`; other database dialects and multi-connection SQLite
pools are rejected. The package is a pre-release installed from GitHub releases, not npm.

## Install and configure

Install the release archive and register the Ace configure command:

```sh
pnpm add https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/releases/download/v0.10.1/kevinjohn-adonisjs-request-deduplication-0.10.1.tgz
node ace configure @kevinjohn/adonisjs-request-deduplication
```

Configure publishes a migration that creates `request_receipts`. Run it with Lucid:

```sh
node ace migration:run
```

If your Lucid connection sets `migrations.paths`, make sure that list includes the path returned by
`app.migrationsPath()` or move the published migration to a configured path. The guard checks the
receipt table and both required unique indexes before callbacks run. The indexes must cover
`(operation, command_id)` and `(operation, request_key)` with BINARY collation on both columns.

## Define an operation

Each operation has a stable name, access check, write callback and exactly one replay visibility
policy. The example uses the simpler policy: current access permits reading the complete stored
result.

```ts
import db from '@adonisjs/lucid/services/db'
import { requestDeduplicator, type Operation } from '@kevinjohn/adonisjs-request-deduplication'

const createNote: Operation<{ body: string }, undefined, { noteId: number }> = {
  name: 'notes.create',
  replayVisibility: 'covered-by-access',
  authorizeAccess: async ({ trx, actorId }) => {
    const user = await trx.from('users').where('id', actorId).first()
    if (!user) throw new Error('User no longer exists')
  },
  work: async ({ trx, actorId, payload }) => {
    const [noteId] = await trx.table('notes').insert({ user_id: actorId, body: payload.body })
    return { noteId }
  },
}

const input = {
  actorId, // derive from authenticated server state
  scopeId: actorId,
  payload: { body },
  requestIdentity: { commandId, requestKey }, // preserve both client values on retry
}

const outcome = await requestDeduplicator.execute(db.connection(), createNote, input)
```

The first successful call returns `{ result: { noteId }, replayed: false }`. A matching retry returns
the stored result with `replayed: true`; it does not insert another note. Keep the operation name,
actor, scope, payload and both identity values stable for a retry. The hash includes the scope and
canonical JSON payload. Reusing an identity with a different payload or scope conflicts.

See the [receipt lifecycle](../reference/README.md) for visibility-sensitive replays, transaction
composition, callback retry safety and retention.
