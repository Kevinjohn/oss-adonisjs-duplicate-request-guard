/*
 * @kevinjohn/adonisjs-request-deduplication
 *
 * (c) 2026 Kevinjohn Gallagher
 *
 * For the full copyright and license information, please view the LICENSE.md
 * file that was distributed with this source code.
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ConsumerUsageError, type Database } from './arguments.ts'

export const packageName = '@kevinjohn/adonisjs-request-deduplication'
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
export const fixtureRoot = join(repoRoot, 'tests/fixtures/release_consumer')
export const fixtureFiles = [
  'consumer.ts',
  'bin/test.ts',
  'tests/consumer.spec.ts',
  'tests/peer_resolution.spec.ts',
  'check_exit_codes.ts',
  'adonisrc.ts',
  'package.json',
  'pnpm-workspace.yaml',
  'tsconfig.json',
]
export const managedPostgresDefaults = {
  containerName: 'request-dedup-pg16',
  port: '55451',
  user: 'package_test',
  database: 'package_test',
}

if (Number(process.versions.node.split('.')[0]) !== 24) {
  throw new Error(`The installed-consumer gate requires Node 24; found ${process.versions.node}`)
}

export type { Database, Profile } from './arguments.ts'
/** CI supplies a PostgreSQL service; otherwise this gate owns a managed PostgreSQL container. */
export const externalPostgres = process.env.CONSUMER_PG_EXTERNAL === '1'

export const tempRoot = join(tmpdir(), `request-dedup-consumer-${randomUUID()}`)
export let databases: Database[] = ['sqlite', 'pg']

export const selectDatabases = (selected: Database[]) => (databases = selected)

export function makeManagedPostgresOptions(environment: NodeJS.ProcessEnv = process.env) {
  return {
    containerName: environment.DB_CONTAINER ?? managedPostgresDefaults.containerName,
    port: environment.DB_PORT ?? managedPostgresDefaults.port,
    user: managedPostgresDefaults.user,
    database: managedPostgresDefaults.database,
  }
}

export function readConsumerEnvironment(
  appRoot: string,
  selected: Database,
  baseEnvironment: NodeJS.ProcessEnv,
  managedPostgresPassword?: string
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    ...baseEnvironment,
    CI: 'true',
    NODE_ENV: 'test',
    PORT: baseEnvironment.PORT ?? '3333',
    HOST: baseEnvironment.HOST ?? 'localhost',
    APP_URL: baseEnvironment.APP_URL ?? 'http://localhost:3333',
    LOG_LEVEL: baseEnvironment.LOG_LEVEL ?? 'error',
    APP_KEY: baseEnvironment.APP_KEY ?? `base64:${randomBytes(32).toString('base64')}`,
    TS_EXEC_PWD: appRoot,
  }
  const withoutDatabaseEnvironment = Object.fromEntries(
    Object.entries(environment).filter(
      ([name]) => !name.startsWith('PG') && !name.startsWith('DB_')
    )
  )
  if (selected === 'sqlite') {
    return {
      ...withoutDatabaseEnvironment,
      DB_CLIENT: 'better-sqlite3',
      DB_DATABASE: join(appRoot, 'tmp', `consumer-${selected}.sqlite3`),
    }
  }
  if (externalPostgres) {
    if (!baseEnvironment.DB_DATABASE) {
      throw new ConsumerUsageError('DB_DATABASE is required when CONSUMER_PG_EXTERNAL=1')
    }
    return {
      ...environment,
      DB_CLIENT: 'pg',
      DB_HOST: baseEnvironment.DB_HOST ?? '127.0.0.1',
      DB_PORT: baseEnvironment.DB_PORT ?? '5432',
    }
  }
  if (!managedPostgresPassword) throw new Error('Managed PostgreSQL credentials are unavailable')
  const managedOptions = makeManagedPostgresOptions(baseEnvironment)
  return {
    ...withoutDatabaseEnvironment,
    DB_CLIENT: 'pg',
    DB_HOST: '127.0.0.1',
    DB_PORT: managedOptions.port,
    DB_USER: managedOptions.user,
    DB_PASSWORD: managedPostgresPassword,
    DB_DATABASE: managedOptions.database,
    DB_SCHEMA: baseEnvironment.DB_SCHEMA,
  }
}
