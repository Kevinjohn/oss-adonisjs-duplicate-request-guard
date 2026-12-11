import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { ListLoader } from '@adonisjs/core/ace'
import Configure from '@adonisjs/core/commands/configure'
import { IgnitorFactory } from '@adonisjs/core/factories'
import type { QueryClientContract } from '@adonisjs/lucid/types/database'
// @ts-expect-error pg does not bundle declarations in this package's build dependencies.
import pg from 'pg'
import {
  requestDeduplicator,
  type ExecuteInput,
  type Operation,
} from '@kevinjohn/adonisjs-request-deduplication'
import type { Operation as SubpathOperation } from '@kevinjohn/adonisjs-request-deduplication/types'
import { execute as executeOld, type Operation as OldOperation } from 'old-duplicate-request-guard'
import { checkExitCodes } from './check_exit_codes.ts'

class FixtureCheckError extends Error {
  constructor(
    readonly check: keyof typeof checkExitCodes,
    cause: unknown
  ) {
    super(check, { cause })
  }
}

let consumerResult: 'passed' | number | undefined

export function recordDiagnosticFailure(error: unknown) {
  if (error instanceof FixtureCheckError) consumerResult = checkExitCodes[error.check]
}

export function getConsumerResult() {
  return consumerResult
}

async function runCheck<T>(check: keyof typeof checkExitCodes, action: () => T | Promise<T>) {
  try {
    return await action()
  } catch (error) {
    throw new FixtureCheckError(check, error)
  }
}

const root = new URL('./', import.meta.url)
const migrations = new URL('database/migrations/', root)

export async function runConsumer() {
  const migrationFile = await runCheck('publish migration via configure', async () => {
    const packageName = '@kevinjohn/adonisjs-request-deduplication'
    const ignitor = new IgnitorFactory()
      .withCoreProviders()
      .withCoreConfig()
      .merge({
        rcFileContents: { providers: [], commands: [async () => new ListLoader([Configure])] },
      })
      .create(root, { importer: (specifier) => import(specifier) })
    await configurePackage(ignitor, packageName)
    const files = await readdir(migrations)
    assert.equal(files.length, 1)
    const published = await readFile(new URL(files[0], migrations), 'utf8')
    await configurePackage(ignitor, packageName)
    assert.deepEqual(await readdir(migrations), files)
    assert.equal(await readFile(new URL(files[0], migrations), 'utf8'), published)

    return files[0]
  })
  const clientType = process.env.DB_CLIENT
  assert.ok(
    clientType === 'pg' || clientType === 'better-sqlite3',
    'DB_CLIENT must select PostgreSQL or SQLite'
  )
  const postgres = clientType === 'pg'
  const schema = process.env.DB_SCHEMA
  if (postgres) assert.ok(schema && /^consumer_[a-f0-9]{32}$/.test(schema))
  const app = new IgnitorFactory()
    .withCoreProviders()
    .withCoreConfig()
    .merge({
      rcFileContents: { providers: [() => import('@adonisjs/lucid/database_provider')] },
      config: {
        database: {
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
                    options: '-c statement_timeout=30000 -c lock_timeout=5000',
                  },
                  searchPath: [schema],
                }
              : { client: 'better-sqlite3', connection: { filename: ':memory:' } },
          },
        },
      },
    })
    .create(root, { importer: (specifier) => import(specifier) })
    .createApp('test')
  let primaryFailure: unknown
  let cleanupFailure: unknown
  try {
    await runCheck('boot consumer application', () => app.init())
    const client = await runCheck('boot consumer application', async () => {
      await app.boot()
      assert.ok(app.isBooted)
      const { default: db } = await import('@adonisjs/lucid/services/db')
      return db.connection()
    })
    await runCheck('run published migration', async () => {
      if (postgres) {
        const version = await client.rawQuery('SHOW server_version_num')
        const major = Math.floor(Number(version.rows[0].server_version_num) / 10_000)
        assert.equal(major, 16, `The PostgreSQL consumer gate needs PostgreSQL 16; found ${major}`)
        const currentSchema = await client.rawQuery('SELECT current_schema() AS name')
        assert.equal(
          currentSchema.rows[0].name,
          schema,
          'The Lucid migration connection must select the parent-owned schema before DDL'
        )
      }
      const { default: Migration } = await import(new URL(migrationFile, migrations).href)
      await new Migration(client, 'receipts', false).execUp()
    })
    await runCheck('verify receipt replay', () => verifyReplay(client, postgres))
  } catch (error) {
    primaryFailure = error
  }
  try {
    await app.terminate()
  } catch (error) {
    cleanupFailure = new FixtureCheckError('terminate consumer application', error)
  }
  if (primaryFailure && cleanupFailure) {
    const cleanupErrors = new AggregateError(
      [primaryFailure, cleanupFailure],
      'Consumer check and application teardown both failed'
    )
    if (primaryFailure instanceof FixtureCheckError) {
      throw new FixtureCheckError(primaryFailure.check, cleanupErrors)
    }
    throw cleanupErrors
  }
  if (primaryFailure) throw primaryFailure
  if (cleanupFailure) throw cleanupFailure
  if (postgres) {
    await runCheck('verify migration in PostgreSQL consumer schema', () =>
      verifyPostgresMigrationTable(schema!)
    )
  }
  consumerResult = 'passed'
}

async function configurePackage(
  ignitor: ReturnType<IgnitorFactory['create']>,
  packageName: string
) {
  await ignitor.ace().handle(['configure', packageName])
  const status = process.exitCode
  if (status !== undefined && status !== 0) {
    throw new Error(`Configure command failed with exit status ${status}`)
  }
}

async function verifyReplay(client: QueryClientContract, postgres: boolean) {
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
  }
}

async function verifyPostgresMigrationTable(schema: string) {
  const client = new pg.Client({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_DATABASE,
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
    statement_timeout: 10_000,
    lock_timeout: 5_000,
  })
  let connectionFailure: Error | undefined
  client.on('error', (error: Error) => {
    connectionFailure ??= error
  })
  let primaryFailure: unknown
  try {
    await client.connect()
    const result = await client.query(
      'SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2',
      [schema, 'request_receipts']
    )
    assert.equal(
      result.rowCount,
      1,
      'Expected the consumer migration table in the parent-owned schema'
    )
  } catch (error) {
    primaryFailure = error
  }
  try {
    await client.end()
  } catch (error) {
    const failure = primaryFailure ?? connectionFailure
    if (failure) {
      throw new AggregateError(
        [failure, error],
        'PostgreSQL table verification and connection cleanup both failed'
      )
    }
    throw error
  }
  if (primaryFailure) throw primaryFailure
  if (connectionFailure) throw connectionFailure
}
