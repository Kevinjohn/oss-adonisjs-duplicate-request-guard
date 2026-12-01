import { getActiveTest } from '@japa/runner'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AppFactory } from '@adonisjs/core/factories/app'
import { LoggerFactory } from '@adonisjs/core/factories/logger'
import { Emitter } from '@adonisjs/core/events'
import { Database } from '@adonisjs/lucid/database'
import type { QueryClientContract } from '@adonisjs/lucid/types/database'
import type { BaseSchema } from '@adonisjs/lucid/schema'
import { RECEIPTS_TABLE, errors } from '../index.ts'
import { makeNoteOperation } from './helpers/note_operation.ts'

const packageRoot = new URL('../', import.meta.url)

/** Renders the published migration stub into a TS module under ./tmp and returns its class. */
export async function loadMigration(stubBody?: string): Promise<typeof BaseSchema> {
  const body =
    stubBody ??
    (await readFile(
      new URL('stubs/make/migration/create_request_receipts_table.stub', packageRoot),
      'utf8'
    ))
  const source = body.replace(/^\{\{\{.*\}\}\}\n/, '')
  const dir = new URL('tmp/', packageRoot)
  await mkdir(dir, { recursive: true })
  const file = new URL(`migration_${process.pid}_${Math.random().toString(36).slice(2)}.ts`, dir)
  await writeFile(file, source)
  try {
    const module = await import(file.href)
    return module.default
  } finally {
    await rm(file, { force: true })
  }
}

/** A file-backed SQLite database with the receipts table and demo host tables. */
export async function createDatabase(pool?: { min?: number; max?: number }, filename?: string) {
  const test = getActiveTest()
  if (!test) throw new Error('Cannot use "createDatabase" outside of a Japa test')
  const directory = await mkdtemp(join(tmpdir(), 'adonisjs-duplicate-request-guard-'))
  const app = new AppFactory().create(pathToFileURL(`${directory}/`), () => {})
  const db = new Database(
    {
      connection: 'sqlite',
      connections: {
        sqlite: {
          client: 'better-sqlite3',
          connection: { filename: filename ?? join(directory, 'db.sqlite3') },
          useNullAsDefault: true,
          ...(pool ? { pool } : {}),
        },
      },
    },
    new LoggerFactory().create(),
    new Emitter(app)
  )
  test.cleanup(async () => {
    await db.manager.closeAll()
    await rm(directory, { recursive: true, force: true })
  })

  const client = db.connection()
  await prepareSchema(client)
  return { db, client, file: join(directory, 'db.sqlite3') }
}

/** Receipts table from the published stub, plus the demo host tables and memberships. */
export async function prepareSchema(client: QueryClientContract) {
  const Migration = await loadMigration()
  await new Migration(client, 'receipts', false).execUp()
  await client.schema.createTable('memberships', (table) => {
    table.string('scope_id')
    table.string('user_id')
    table.string('role')
  })
  await client.schema.createTable('proofs', (table) => {
    table.string('token').primary()
    table.string('user_id')
    table.boolean('used').defaultTo(false)
  })
  await client.schema.createTable('notes', (table) => {
    table.increments('id')
    table.string('scope_id')
    table.string('body')
  })
  await client.table('memberships').multiInsert([
    { scope_id: 's1', user_id: 'alice', role: 'owner' },
    { scope_id: 's1', user_id: 'bob', role: 'owner' },
  ])
}

export { DeniedException, makeNoteOperation } from './helpers/note_operation.ts'

export async function addProof(client: QueryClientContract, token: string, userId = 'alice') {
  await client.table('proofs').insert({ token, user_id: userId })
}

export const makeOperationInput = (
  sequenceNumber: number,
  extra: Record<string, unknown> = {}
) => ({
  actorId: 'alice',
  scopeId: 's1',
  payload: { body: `note ${sequenceNumber}` },
  requestIdentity: { commandId: `c${sequenceNumber}`, requestKey: `k${sequenceNumber}` },
  ...extra,
})

export const listReceipts = (client: QueryClientContract) => client.from(RECEIPTS_TABLE).select('*')
export const countRows = async (client: QueryClientContract, table: string) => {
  const [row] = await client.from(table).count('* as n')
  return Number(row.n)
}

export { errors }

/** Fails a test that would otherwise hang: the promise, or an error after `timeoutMs`. */
export async function awaitWithDeadline<T>(promise: Promise<T>, timeoutMs = 5000): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const hung = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`hung for ${timeoutMs} ms`)), timeoutMs)
  })
  try {
    return await Promise.race([promise, hung])
  } finally {
    clearTimeout(timer)
  }
}

export function makeSignal() {
  let fire!: () => void
  const fired = new Promise<void>((resolve) => (fire = resolve))
  return { fire, fired }
}

/** Waits for the signal, or gives up after `timeoutMs`: a serialized sibling never sends it. */
export const awaitOrSkip = (fired: Promise<void>, timeoutMs = 300) =>
  Promise.race([fired, new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))])

export function makeNamedOperation(name: string) {
  const op = makeNoteOperation()
  return { ...op, operation: { ...op.operation, name } }
}

export const makeAuthorizedOperationInput = (sequenceNumber: number) => ({
  ...makeOperationInput(sequenceNumber),
  authorization: { proofToken: `p${sequenceNumber}` },
})
export const sleep = (delayMs: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, delayMs))

/** The error code a settled call failed with, or 'fulfilled'. */
export const readOutcomeCode = (result: PromiseSettledResult<unknown>) =>
  result.status === 'fulfilled'
    ? 'fulfilled'
    : ((result.reason as { code?: string }).code ?? (result.reason as Error).message)

export async function listReceiptStates(client: Parameters<typeof listReceipts>[0]) {
  const rows = await listReceipts(client)
  return rows.map((row) => [row.command_id, row.state]).sort()
}
