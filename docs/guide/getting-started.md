# Getting started

Request Deduplication runs on Node.js 24.11.1+, AdonisJS 7 and Lucid 22. Version 0.11.2 supports
`better-sqlite3` with `pool.max: 1` and `pg` with PostgreSQL 16 and standard pooling. Other database dialects and multi-connection SQLite pools are
rejected. The package is a pre-release installed from GitHub releases, not npm.

## Install and configure

Install the release archive and run Ace configure with `@adonisjs/assembler ^8.0.0` available as a
host dev dependency:

```sh
pnpm add https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/releases/download/v0.11.2/kevinjohn-adonisjs-request-deduplication-0.11.2.tgz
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

For an older PostgreSQL table with `varchar(255)` identity columns, convert all four columns
before using the default `maxIdentityBytes` of 1,024. The guard compares the configured byte
limit with column capacity even for short input. An explicit limit of 255 bytes or less can fit
those columns while you prepare the upgrade. Run the change in a Lucid migration. PostgreSQL
rebuilds the affected indexes during the type changes.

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
policy. This example assumes that a current actor can read the stored ID of a note they created.
It uses an application-generated UUID as `notes.id` on either database.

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
