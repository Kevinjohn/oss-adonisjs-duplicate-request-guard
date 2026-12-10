/*
 * @kevinjohn/adonisjs-request-deduplication
 *
 * (c) 2026 Kevinjohn Gallagher
 *
 * For the full copyright and license information, please view the LICENSE.md
 * file that was distributed with this source code.
 */

import { randomBytes } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Database, parseConsumerArguments } from './arguments.ts'

export const packageName = '@kevinjohn/adonisjs-request-deduplication'
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
export const fixtureRoot = join(repoRoot, 'tests/fixtures/release_consumer')

if (Number(process.versions.node.split('.')[0]) !== 24) {
  throw new Error(`The installed-consumer gate requires Node 24; found ${process.versions.node}`)
}

export type { Database, Profile } from './arguments.ts'
export const { profiles, databases } = parseConsumerArguments(process.argv.slice(2))
/** CI and Docker runs supply their own PostgreSQL; otherwise `bin/pg.sh` manages one. */
export const externalPostgres = process.env.CONSUMER_PG_EXTERNAL === '1'

export const tempRoot = await mkdtemp(join(tmpdir(), 'request-dedup-consumer-'))

export function readConsumerEnvironment(appRoot: string, selected: Database): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    CI: 'true',
    NODE_ENV: 'test',
    PORT: process.env.PORT ?? '3333',
    HOST: process.env.HOST ?? 'localhost',
    APP_URL: process.env.APP_URL ?? 'http://localhost:3333',
    LOG_LEVEL: process.env.LOG_LEVEL ?? 'error',
    APP_KEY: process.env.APP_KEY ?? `base64:${randomBytes(32).toString('base64')}`,
  }
  if (selected === 'sqlite') {
    return {
      ...environment,
      DB_CLIENT: 'better-sqlite3',
      DB_DATABASE: join(appRoot, 'tmp', `consumer-${selected}.sqlite3`),
    }
  }
  if (externalPostgres) return { ...environment, DB_CLIENT: 'pg' }
  // A managed run targets only the cluster `bin/pg.sh` starts, whatever the caller exported.
  const managed = Object.fromEntries(
    Object.entries(environment).filter(([name]) => !name.startsWith('PG'))
  )
  return {
    ...managed,
    DB_CLIENT: 'pg',
    DB_HOST: '127.0.0.1',
    DB_PORT: process.env.DB_PORT ?? '55451',
    DB_USER: 'package_test',
    DB_PASSWORD: process.env.DB_PASSWORD ?? 'package_test',
    DB_DATABASE: 'package_test',
  }
}
