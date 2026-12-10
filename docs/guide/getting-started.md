# Getting started

Request Deduplication runs on Node.js 24+, AdonisJS 7 and Lucid 22. The current release supports
`better-sqlite3` with `pool.max: 1`. The unreleased PostgreSQL candidate supports `pg` with
PostgreSQL 16 and standard pooling. Other database dialects and multi-connection SQLite pools are
rejected. The package is a pre-release installed from GitHub releases, not npm.

## Install and configure

Install the release archive and register the Ace configure command:

```sh
pnpm add https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/releases/download/v0.11.0/kevinjohn-adonisjs-request-deduplication-0.11.0.tgz
node ace configure @kevinjohn/adonisjs-request-deduplication
```

Configure publishes a migration that creates `request_receipts`. Run it with Lucid:

```sh
node ace migration:run
```

If your Lucid connection sets `migrations.paths`, make sure that list includes the path returned by
`app.migrationsPath()` or move the published migration to a configured path. The guard checks the
receipt table and both required unique indexes before callbacks run. SQLite indexes use BINARY
collation. Each PostgreSQL index key uses the deterministic collation of its column and standard
btree equality on `(operation, command_id)` and `(operation, request_key)`. Deferrable indexes
that participate in conflict arbitration are incompatible.

Ordinary PostgreSQL table inheritance is rejected because parent unique indexes do not cover rows
stored in ordinary child tables. Declarative partitions remain supported when the parent and its
partitions satisfy the required constraints and index checks. Pause guarded traffic and receipt
maintenance and drain open transactions before changing receipt storage or its schema. Resume
after the migration completes.

When upgrading an older PostgreSQL table created with `varchar(255)` columns, convert all four
identity columns before using identities over 255 characters or configuring a byte limit above 255.
Run this in a Lucid migration; PostgreSQL rebuilds the affected indexes during the type changes:

```ts
await this.db.rawQuery(`
  ALTER TABLE request_receipts
    ALTER COLUMN scope_id TYPE text COLLATE pg_catalog."C" USING scope_id::text,
    ALTER COLUMN command_id TYPE text COLLATE pg_catalog."C" USING command_id::text,
    ALTER COLUMN operation TYPE text COLLATE pg_catalog."C" USING operation::text,
    ALTER COLUMN request_key TYPE text COLLATE pg_catalog."C" USING request_key::text
`)
```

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

See the [receipt lifecycle](../reference/) for visibility-sensitive replays, transaction
composition, callback retry safety and retention.
