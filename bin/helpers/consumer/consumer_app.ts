import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
// @ts-expect-error pg does not bundle declarations in this package's build dependencies.
import pg from 'pg'
import { stripVTControlCharacters } from 'node:util'
import { verifyInstalledCandidate, type CandidateArchive } from '../consumer_archive.ts'
import { runConsumerCheck } from './diagnostics.ts'
import { copyFixture } from './fixture.ts'
import { runCommand } from './harness.ts'
import {
  type Database,
  type Profile,
  databases,
  fixtureRoot,
  packageName,
  readConsumerEnvironment,
  repoRoot,
  tempRoot,
} from './settings.ts'

const floorPeers = {
  '@adonisjs/core': '7.0.0',
  '@adonisjs/lucid': '22.0.0',
  'typescript': '5.9.3',
}

type PostgresClient = {
  connect(): Promise<void>
  query(sql: string, values?: unknown[]): Promise<{ rowCount: number | null; rows: unknown[] }>
  end(): Promise<void>
}

const postgresOwner = randomUUID()

async function withPostgresAdmin<T>(
  environment: NodeJS.ProcessEnv,
  action: (client: PostgresClient) => Promise<T>
) {
  const client = new pg.Client({
    host: environment.DB_HOST,
    port: Number(environment.DB_PORT),
    user: environment.DB_USER,
    password: environment.DB_PASSWORD,
    database: environment.DB_DATABASE,
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
    statement_timeout: 10_000,
    lock_timeout: 5_000,
  })
  let connectionFailure: Error | undefined
  client.on('error', (error: Error) => {
    connectionFailure = error
  })
  let result!: T
  let failure: unknown
  try {
    await client.connect()
    result = await action(client)
    if (connectionFailure) throw connectionFailure
  } catch (error) {
    failure = error
  }
  try {
    await client.end()
  } catch (error) {
    failure = failure
      ? new AggregateError(
          [failure, error],
          'PostgreSQL operation and connection cleanup both failed'
        )
      : error
  }
  if (failure) throw failure
  return result
}

async function installPackedPackage(appRoot: string, archive: string, profile: Profile) {
  const manifestPath = join(appRoot, 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.dependencies[packageName] = `file:${archive}`
  if (profile === 'floor') {
    manifest.dependencies['@adonisjs/core'] = floorPeers['@adonisjs/core']
    manifest.dependencies['@adonisjs/lucid'] = floorPeers['@adonisjs/lucid']
    manifest.devDependencies.typescript = floorPeers.typescript
    manifest.devDependencies.typescript6 = 'npm:typescript@6.0.3'
  } else {
    manifest.dependencies['@adonisjs/core'] = '^7.0.0'
    manifest.dependencies['@adonisjs/lucid'] = '^22.0.0'
    manifest.devDependencies.typescript5 = 'npm:typescript@5.9.3'
    manifest.devDependencies.typescript = '^6.0.3'
  }
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  await runCommand({
    command: 'pnpm',
    args: ['install', '--no-frozen-lockfile'],
    cwd: appRoot,
  })
}

async function inspectInstalledPackage(appRoot: string, archive: CandidateArchive) {
  const packageRoot = join(appRoot, 'node_modules', packageName)
  const installedPath = await realpath(packageRoot)
  const appModules = await realpath(join(appRoot, 'node_modules'))
  const sourceRoot = await realpath(repoRoot)
  assert.ok(installedPath.startsWith(`${appModules}${sep}`))
  assert.ok(!installedPath.startsWith(`${sourceRoot}${sep}`))
  await verifyInstalledCandidate(archive, installedPath)

  const metadata = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
  assert.equal(metadata.name, packageName)
  const storeEntries = await readdir(join(appModules, '.pnpm'))
  const copies = storeEntries.filter((entry) =>
    entry.startsWith('@kevinjohn+adonisjs-request-deduplication@')
  )
  assert.equal(copies.length, 1, `Expected one installed package copy; found ${copies.length}`)
  const archiveListing = await runConsumerCheck('list packed archive files', () =>
    runCommand({
      command: 'tar',
      args: ['-tzf', archive.path],
      cwd: appRoot,
    })
  )
  const archiveFiles = archiveListing.split('\n').filter(Boolean)
  assert.ok(archiveFiles.includes('package/build/index.js'))
  assert.ok(archiveFiles.includes('package/build/index.d.ts'))
  assert.ok(archiveFiles.includes('package/build/stubs/main.js'))
  assert.ok(
    archiveFiles.includes('package/build/stubs/make/migration/create_request_receipts_table.stub')
  )
  assert.ok(!archiveFiles.some((file) => /package\/(?:src|tests|bin)\//.test(file)))
  assert.ok(!archiveFiles.some((file) => /package\/build\/(?:bin|tests)\//.test(file)))
  assert.ok(archiveFiles.some((file) => /^package\/build\/.*\.d\.ts$/.test(file)))
  return { installedPath, version: metadata.version }
}

async function verifyPeerResolution(
  appRoot: string,
  environment: NodeJS.ProcessEnv,
  profile: Profile
) {
  await runConsumerCheck('verify installed peer resolution', () =>
    runCommand({
      command: process.execPath,
      args: [
        '--import=@poppinss/ts-exec',
        '--experimental-import-meta-resolve',
        'bin/test.ts',
        '--peer-resolution',
      ],
      cwd: appRoot,
      environment: { ...environment, CONSUMER_PEER_PROFILE: profile },
    })
  )
  console.log('Host and candidate peer versions match the declared ranges.')

  const compilers = [
    ['typescript', profile === 'floor' ? '5.9.3' : '6.x'],
    [profile === 'floor' ? 'typescript6' : 'typescript5', profile === 'floor' ? '6.0.3' : '5.9.3'],
  ] as const
  for (const [name, version] of compilers) {
    const compiler = `node_modules/${name}/bin/tsc`
    await runConsumerCheck(`verify TypeScript ${version} version`, async () => {
      const actualOutput = await runCommand({
        command: process.execPath,
        args: [compiler, '--version'],
        cwd: appRoot,
        environment,
      })
      const actual = actualOutput.trim()
      if (version === '6.x') {
        assert.match(actual, /^Version 6\.\d+\.\d+$/)
      } else {
        assert.equal(actual, `Version ${version}`)
      }
    })
    await runConsumerCheck(`typecheck with TypeScript ${version}`, () =>
      runCommand({
        command: process.execPath,
        args: [compiler, '--noEmit'],
        cwd: appRoot,
        environment,
      })
    )
  }
}

async function verifyConsumerRuntime(
  appRoot: string,
  database: Database,
  environment: NodeJS.ProcessEnv
) {
  const output = await runConsumerCheck(
    'run consumer application',
    () =>
      runCommand({
        command: process.execPath,
        args: ['--import=@poppinss/ts-exec', 'bin/test.ts', '--diagnostic-exit-codes'],
        cwd: appRoot,
        environment,
      }),
    database
  )
  await runConsumerCheck(
    'verify consumer runtime completion',
    () =>
      assert.match(
        stripVTControlCharacters(output),
        database === 'pg'
          ? /Packed consumer PostgreSQL migration and runtime checks passed\./
          : /Packed consumer SQLite migration and runtime checks passed\./
      ),
    database
  )
}

async function runConsumerDatabase(
  appRoot: string,
  database: Database,
  profile: Profile,
  baseEnvironment: NodeJS.ProcessEnv,
  managedPostgresPassword?: string
) {
  const schema = database === 'pg' ? `consumer_${randomUUID().replaceAll('-', '')}` : undefined
  const environment = readConsumerEnvironment(
    appRoot,
    database,
    baseEnvironment,
    managedPostgresPassword
  )
  if (schema) environment.DB_SCHEMA = schema
  let schemaMayExist = false
  let failure: unknown
  try {
    if (database === 'pg' && schema) {
      schemaMayExist = true
      await runConsumerCheck(
        'create PostgreSQL consumer schema',
        () =>
          withPostgresAdmin(environment, async (client) => {
            await client.query('BEGIN')
            try {
              await client.query(`CREATE SCHEMA "${schema}"`)
              await client.query(`COMMENT ON SCHEMA "${schema}" IS '${postgresOwner}'`)
              await client.query('COMMIT')
            } catch (error) {
              await client.query('ROLLBACK').catch(() => undefined)
              throw error
            }
          }),
        database
      )
    }
    await verifyConsumerRuntime(appRoot, database, environment)
    console.log(`Installed consumer passed (${profile}, ${database})`)
  } catch (error) {
    failure = error
  }
  if (schemaMayExist && schema) {
    try {
      await runConsumerCheck(
        'remove PostgreSQL consumer schema',
        () =>
          withPostgresAdmin(environment, async (client) => {
            const owner = await client.query(
              "SELECT obj_description(oid, 'pg_namespace') AS owner FROM pg_namespace WHERE nspname = $1",
              [schema]
            )
            if (
              owner.rows[0] &&
              (owner.rows[0] as { owner: string | null }).owner === postgresOwner
            ) {
              await client.query(`DROP SCHEMA "${schema}" CASCADE`)
            }
          }),
        database
      )
    } catch (error) {
      failure = failure
        ? new AggregateError(
            [failure, error],
            'Consumer run and PostgreSQL schema cleanup both failed'
          )
        : error
    }
  }
  if (failure) throw failure
}

export async function runConsumerApp(
  archive: CandidateArchive,
  profile: Profile,
  baseEnvironment: NodeJS.ProcessEnv = process.env,
  managedPostgresPassword?: string
) {
  const appRoot = join(tempRoot, profile)
  await runConsumerCheck('copy consumer fixture', () => copyFixture(fixtureRoot, appRoot))
  await runConsumerCheck('install candidate in consumer', () =>
    installPackedPackage(appRoot, archive.path, profile)
  )
  const installed = await runConsumerCheck('verify packed exports and installed package', () =>
    inspectInstalledPackage(appRoot, archive)
  )
  const environment = readConsumerEnvironment(appRoot, 'sqlite', baseEnvironment)
  await verifyPeerResolution(appRoot, environment, profile)
  for (const database of databases) {
    await runConsumerDatabase(appRoot, database, profile, baseEnvironment, managedPostgresPassword)
  }
  return { appRoot, ...installed }
}
