import assert from 'node:assert/strict'
import pg from 'pg'
import { readdir, readFile } from 'node:fs/promises'
import { ListLoader } from '@adonisjs/core/ace'
import Configure from '@adonisjs/core/commands/configure'
import { IgnitorFactory } from '@adonisjs/core/factories'
import { AppFactory } from '@adonisjs/core/factories/app'
import { LoggerFactory } from '@adonisjs/core/factories/logger'
import { Emitter } from '@adonisjs/core/events'
import { Database } from '@adonisjs/lucid/database'
import type { QueryClientContract } from '@adonisjs/lucid/types/database'
import {
  requestDeduplicator,
  type ExecuteInput,
  type Operation,
} from '@kevinjohn/adonisjs-request-deduplication'
import type { Operation as SubpathOperation } from '@kevinjohn/adonisjs-request-deduplication/types'
import { execute as executeOld, type Operation as OldOperation } from 'old-duplicate-request-guard'

// Compile against both archives' declarations. An inferred parser result must reach work and
// an inferred operation result must reach the caller without falling back to any.
export async function verifyInference(
  client: QueryClientContract,
  input: ExecuteInput<{ body: string }>
) {
  const { requestIdentity, ...baseInput } = input
  const old = await executeOld(
    client,
    {
      name: 'old.inferred',
      authorizeAccess() {},
      parseAuthorization: () => 'proof',
      work({ payload }, proof) {
        // @ts-expect-error The inferred proof must not be any.
        const invalidProof: number = proof
        void invalidProof
        return { text: payload.body + proof.toUpperCase() }
      },
    },
    { ...baseInput, command: requestIdentity }
  )
  const current = await requestDeduplicator.execute(
    client,
    {
      name: 'current.inferred',
      authorizeAccess() {},
      replayVisibility: 'covered-by-access',
      parseAuthorization: () => 'proof',
      work({ payload }, proof) {
        // @ts-expect-error The inferred proof must not be any.
        const invalidProof: number = proof
        void invalidProof
        return { text: payload.body + proof.toUpperCase() }
      },
    },
    input
  )
  const oldText: string = old.result.text
  const currentText: string = current.result.text
  // @ts-expect-error The old archive must infer the result type.
  const wrongOld: number = old.result.text
  // @ts-expect-error The current archive must infer the result type.
  const wrongCurrent: number = current.result.text
  return [oldText, currentText, wrongOld, wrongCurrent]
}

const root = new URL('./', import.meta.url)
const packageName = '@kevinjohn/adonisjs-request-deduplication'
const ignitor = new IgnitorFactory()
  .withCoreProviders()
  .withCoreConfig()
  .merge({ rcFileContents: { providers: [], commands: [async () => new ListLoader([Configure])] } })
  .create(root, { importer: (specifier) => import(specifier) })
const migrations = new URL('database/migrations/', root)
await ignitor.ace().handle(['configure', packageName])
const files = await readdir(migrations)
assert.equal(files.length, 1)
const published = await readFile(new URL(files[0], migrations), 'utf8')
await ignitor.ace().handle(['configure', packageName])
assert.deepEqual(await readdir(migrations), files)
assert.equal(await readFile(new URL(files[0], migrations), 'utf8'), published)

const app = new AppFactory().create(root, () => {})
const clientType = process.env.DB_CLIENT
assert.ok(
  clientType === 'pg' || clientType === 'better-sqlite3',
  'DB_CLIENT must select PostgreSQL or SQLite'
)
const postgres = clientType === 'pg'
const schema = process.env.DB_SCHEMA
if (postgres) assert.match(schema ?? '', /^consumer_[a-f0-9]{32}$/)
const postgresClient = postgres
  ? new pg.Client({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_DATABASE,
      options: `-c search_path=${schema}`,
    })
  : undefined
const db = new Database(
  {
    connection: 'test',
    connections: {
      test: postgres
        ? {
            client: 'pg',
            connection: {
              host: process.env.DB_HOST,
              port: Number(process.env.DB_PORT),
              user: process.env.DB_USER,
              password: process.env.DB_PASSWORD,
              database: process.env.DB_DATABASE,
            },
            searchPath: [schema!],
          }
        : { client: 'better-sqlite3', connection: { filename: ':memory:' } },
    },
  },
  new LoggerFactory().create(),
  new Emitter(app)
)
try {
  if (postgresClient) {
    await postgresClient.connect()
    const { rows } = await postgresClient.query('SHOW server_version_num')
    const major = Math.floor(Number(rows[0].server_version_num) / 10_000)
    assert.equal(major, 16, `The PostgreSQL consumer gate needs PostgreSQL 16; found ${major}`)
    const currentSchema = await postgresClient.query('SELECT current_schema() AS name')
    assert.equal(
      currentSchema.rows[0].name,
      schema,
      'The parent-owned schema must be selected before DDL'
    )
  }
  const client = db.connection()
  const { default: Migration } = await import(new URL(files[0], migrations).href)
  await new Migration(client, 'receipts', false).execUp()
  let fresh = 0
  let access = 0
  let replay = 0
  const operation = {
    name: 'notes.create',
    authorizeAccess() {
      access++
    },
    authorizeReplay() {
      replay++
    },
    parseAuthorization(raw) {
      assert.equal(raw, 'host-validated proof')
      return raw
    },
    authorizeExecute(_context, proof) {
      assert.equal(proof.toUpperCase(), 'HOST-VALIDATED PROOF')
    },
    work(_context, proof) {
      assert.equal(proof, 'host-validated proof')
      return { noteId: ++fresh }
    },
  } satisfies Operation<{ body: string }, string, { noteId: number }>
  const oldOperation: OldOperation<{ body: string }, string, { noteId: number }> = operation
  const subpathOperation: SubpathOperation<{ body: string }, string, { noteId: number }> = operation
  const input: ExecuteInput<{ body: string }> = {
    actorId: 'authenticated-actor',
    scopeId: 'host-authorized-scope',
    payload: { body: 'note' },
    requestIdentity: { commandId: 'client-id', requestKey: 'client-key' },
    authorization: 'host-validated proof',
  }
  if (postgres) {
    await client.transaction(async (trx) => {
      const first = await requestDeduplicator.executeIn(trx, operation, input)
      assert.deepEqual(first, { replayed: false, result: { noteId: 1 } })
      const repeated = await requestDeduplicator.executeIn(trx, operation, {
        ...input,
        authorization: undefined,
      })
      assert.deepEqual(repeated, { replayed: true, result: first.result })
      const failedInput = {
        ...input,
        requestIdentity: { commandId: 'failed-id', requestKey: 'failed-key' },
      }
      await assert.rejects(
        requestDeduplicator.executeIn(
          trx,
          {
            ...operation,
            async authorizeExecute({ trx: tx }) {
              await assert.rejects(tx.rawQuery('SELECT 1 / 0'), { code: '22012' })
            },
          },
          failedInput
        ),
        { code: '25P02', severity: 'ERROR' }
      )
      assert.equal(fresh, 1)
      assert.deepEqual(await requestDeduplicator.executeIn(trx, operation, failedInput), {
        replayed: false,
        result: { noteId: 2 },
      })
    })
    assert.equal((await client.from('request_receipts')).length, 2)
    console.log('Packed consumer PostgreSQL migration and runtime checks passed.')
  } else {
    const initial = await executeOld(client, oldOperation, {
      ...input,
      command: input.requestIdentity,
    })
    assert.deepEqual(initial, { replayed: false, result: { noteId: 1 } })
    const repeated = await requestDeduplicator.execute(client, subpathOperation, {
      ...input,
      authorization: undefined,
    })
    assert.deepEqual(repeated, { replayed: true, result: initial.result })
    assert.deepEqual(
      await requestDeduplicator.execute(client, operation, {
        ...input,
        requestIdentity: { commandId: 'fresh-id', requestKey: 'fresh-key' },
      }),
      { replayed: false, result: { noteId: 2 } }
    )
    assert.equal(access, 3)
    assert.equal(replay, 1)
    assert.equal(fresh, 2)
    assert.equal((await client.from('request_receipts')).length, 2)
    console.log('Packed consumer SQLite migration and runtime checks passed.')
  }
} finally {
  try {
    await db.manager.closeAll()
  } finally {
    await postgresClient?.end()
  }
}
