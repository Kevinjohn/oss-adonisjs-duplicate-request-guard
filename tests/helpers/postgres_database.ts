import { randomUUID } from 'node:crypto'
import { AppFactory } from '@adonisjs/core/factories/app'
import { LoggerFactory } from '@adonisjs/core/factories/logger'
import { Emitter } from '@adonisjs/core/events'
import { Database } from '@adonisjs/lucid/database'
import { getActiveTest } from '@japa/runner'
import { prepareSchema } from '../helpers.ts'

export const postgresEnabled = process.env.DB_CLIENT === 'pg'

export function makePostgresDatabase(searchPath: string[] = []) {
  const app = new AppFactory().create(new URL('../../', import.meta.url), () => {})
  return new Database(
    {
      connection: 'postgres',
      connections: {
        postgres: {
          client: 'pg',
          connection: {
            host: process.env.DB_HOST ?? '127.0.0.1',
            port: Number(process.env.DB_PORT ?? 5432),
            database: process.env.DB_DATABASE ?? 'package_test',
            user: process.env.DB_USER ?? 'postgres',
            password: process.env.DB_PASSWORD ?? 'postgres',
          },
          searchPath,
          pool: { min: 0, max: 5 },
        },
      },
    },
    new LoggerFactory().create(),
    new Emitter(app)
  )
}

export async function createPostgresDatabase() {
  const test = getActiveTest()!
  const schema = `receipt_test_${randomUUID().replaceAll('-', '')}`
  const db = makePostgresDatabase([schema])
  const client = db.connection()
  test.cleanup(async () => {
    try {
      await client.rawQuery(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    } finally {
      await db.manager.closeAll()
    }
  })
  await client.rawQuery(`CREATE SCHEMA ${schema}`)
  await prepareSchema(client)
  return { client, schema }
}
