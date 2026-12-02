import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from '@japa/runner'
import { ListLoader } from '@adonisjs/core/ace'
import Configure from '@adonisjs/core/commands/configure'
import { IgnitorFactory } from '@adonisjs/core/factories'
import { LoggerFactory } from '@adonisjs/core/factories/logger'
import { Emitter } from '@adonisjs/core/events'
import { Database } from '@adonisjs/lucid/database'
import { MigrationRunner } from '@adonisjs/lucid/migration'
import { sourceFiles } from '@adonisjs/lucid/utils'
import { configure } from '../configure.ts'
import { requestDeduplicator } from '../index.ts'
import { makeOperationInput, makeSignal } from './helpers.ts'

const PACKAGE = '@kevinjohn/adonisjs-request-deduplication'

test('configure publishes the receipts migration once, and it works', async ({ assert, fs }) => {
  const root = fs.basePath
  await fs.create('package.json', '{"type":"module"}')
  await fs.create('tsconfig.json', '{}')
  await fs.create(
    'adonisrc.ts',
    `import { defineConfig } from '@adonisjs/core/app'\nexport default defineConfig({})\n`
  )
  await symlink(
    fileURLToPath(new URL('../node_modules', import.meta.url)),
    join(root, 'node_modules')
  )
  const importer = (specifier: string) =>
    specifier === PACKAGE ? import(new URL('../index.ts', import.meta.url).href) : import(specifier)
  const ignitor = new IgnitorFactory()
    .withCoreProviders()
    .withCoreConfig()
    .merge({
      rcFileContents: {
        directories: { migrations: 'custom/migrations' },
        providers: [],
        commands: [async () => new ListLoader([Configure])],
      },
    })
    .create(pathToFileURL(`${root}/`), { importer })

  // First run on a fresh app: no migrations directory exists yet.
  const relativeMigrations = 'custom/migrations'
  const migrationsDir = join(root, relativeMigrations)
  await ignitor.ace().handle(['configure', PACKAGE])
  const files = await readdir(migrationsDir)
  assert.lengthOf(files, 1)
  assert.match(files[0], /^\d+_create_request_receipts_table\.ts$/)
  const publishedPath = join(relativeMigrations, files[0])
  await assert.fileContains(publishedPath, "protected tableName = 'request_receipts'")
  const published = await fs.contents(publishedPath)

  // A rerun keeps the first file and its contents.
  await ignitor.ace().handle(['configure', PACKAGE])
  assert.deepEqual(await readdir(migrationsDir), files)
  await assert.fileEquals(publishedPath, published)

  const discover = () => sourceFiles(pathToFileURL(`${root}/`), relativeMigrations, false)
  const initial = await discover()
  assert.lengthOf(initial.files, 1)
  const nestedDir = join(migrationsDir, 'prior')
  await mkdir(nestedDir)
  const nestedMigration = join(nestedDir, files[0])
  await rename(join(migrationsDir, files[0]), nestedMigration)
  await ignitor.ace().handle(['configure', PACKAGE])
  const { files: discovered } = await discover()
  assert.deepEqual(
    discovered.map(({ absPath }) => absPath),
    [nestedMigration]
  )

  // Before any database has applied the migration, also exercise a compiled JavaScript identity.
  const javascriptMigration = nestedMigration.replace(/\.ts$/, '.js')
  await writeFile(javascriptMigration, published.replace('protected tableName', 'tableName'))
  await rm(nestedMigration)

  const app = ignitor.createApp('console')
  await app.init()
  const db = new Database(
    {
      connection: 'sqlite',
      connections: {
        sqlite: {
          client: 'better-sqlite3',
          connection: { filename: join(root, 'db.sqlite3') },
          useNullAsDefault: true,
        },
      },
    },
    new LoggerFactory().create(),
    new Emitter(app)
  )
  try {
    const runner = new MigrationRunner(db, app, { direction: 'up' })
    const before = await runner.getList()
    assert.deepEqual(before, [
      {
        name: `custom/migrations/prior/${files[0].slice(0, -3)}`,
        status: 'pending',
      },
    ])
    await ignitor.ace().handle(['configure', PACKAGE])
    assert.deepEqual(await runner.getList(), before)
    await runner.run()
    assert.isNull(runner.error)
    assert.lengthOf(Object.keys(runner.migratedFiles), 1)

    const operation = {
      name: 'setup.check',
      authorizeAccess() {},
      replayVisibility: 'covered-by-access' as const,
      work: () => ({ created: true }),
    }
    const input = makeOperationInput(1)
    const client = db.connection()
    await requestDeduplicator.execute(client, operation, input)
    assert.deepEqual(await requestDeduplicator.execute(client, operation, input), {
      replayed: true,
      result: { created: true },
    })
  } finally {
    await db.manager.closeAll()
  }
}).timeout(20_000)

test('simultaneous configure publication is exclusive and a later run preserves the file', async ({
  assert,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'adonisjs-duplicate-request-guard-claim-'))
  const migrationsPath = join(root, 'migrations')
  const alias = join(root, 'alias')
  await symlink(root, alias)
  const publishing = makeSignal()
  const proceed = makeSignal()
  const command = {
    app: {
      migrationsPath: () => migrationsPath,
      makePath: (name: string) => join(root, name),
    },
    logger: { info() {} },
    createCodemods: async () => ({
      makeUsingStub: async (
        _root: string,
        _stub: string,
        data: { migration: { filename: string } }
      ) => {
        publishing.fire()
        await proceed.fired
        await mkdir(migrationsPath, { recursive: true })
        await writeFile(join(migrationsPath, data.migration.filename), 'published migration')
      },
    }),
  } as unknown as Configure
  const first = configure(command)
  try {
    await publishing.fired
    await assert.rejects(() => readdir(migrationsPath), /ENOENT/)
    const aliasedCommand = {
      ...command,
      app: {
        migrationsPath: () => join(alias, 'migrations'),
        makePath: (name: string) => join(alias, name),
      },
    } as unknown as Configure
    const originalTmpdir = process.env.TMPDIR
    process.env.TMPDIR = root
    try {
      await assert.rejects(
        () => configure(aliasedCommand),
        /^request receipts migration publication is already claimed; .*Lock directory: .*\.request-receipts-configure\.lock$/
      )
    } finally {
      if (originalTmpdir === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = originalTmpdir
    }
    proceed.fire()
    await first
    const files = await readdir(migrationsPath)
    assert.lengthOf(files, 1)
    await configure(command)
    assert.deepEqual(await readdir(migrationsPath), files)
    assert.equal(await readFile(join(migrationsPath, files[0]), 'utf8'), 'published migration')
  } finally {
    proceed.fire()
    await first.catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
})

test('a failed publication releases the claim for a later configure', async ({ assert }) => {
  const root = await mkdtemp(join(tmpdir(), 'adonisjs-duplicate-request-guard-claim-failed-'))
  try {
    let failPublication = true
    const command = {
      app: { migrationsPath: () => root, makePath: (name: string) => join(root, name) },
      logger: { info() {} },
      createCodemods: async () => ({
        makeUsingStub: async (
          _root: string,
          _stub: string,
          data: { migration: { filename: string } }
        ) => {
          if (failPublication) throw new Error('publication failed')
          await writeFile(join(root, data.migration.filename), 'migration')
        },
      }),
    } as unknown as Configure
    await assert.rejects(() => configure(command), /publication failed/)
    assert.deepEqual(await readdir(root), [])
    failPublication = false
    await configure(command)
    assert.lengthOf(await readdir(root), 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

for (const fails of [true, false]) {
  test(`configure reports the ${fails ? 'publication' : 'cleanup'} failure when the claim cannot be removed`, async ({
    assert,
    fs,
  }) => {
    const root = fs.basePath
    await fs.create('package.json', '{}')
    const claim = join(root, '.request-receipts-configure.lock')
    const publicationError = new Error('publication failed')
    const command = {
      app: {
        migrationsPath: () => join(root, 'migrations'),
        makePath: (name: string) => join(root, name),
      },
      createCodemods: async () => ({
        makeUsingStub: async () => {
          await mkdir(join(claim, 'occupied'))
          if (fails) throw publicationError
        },
      }),
    } as unknown as Configure

    const [result] = await Promise.allSettled([configure(command)])
    assert.deepEqual(await readdir(claim), ['occupied'])
    assert.equal(result.status, 'rejected')
    if (result.status === 'rejected') {
      if (fails) assert.strictEqual(result.reason, publicationError)
      else assert.equal(result.reason.code, 'ENOTEMPTY')
    }
  })
}

test('configure stops when the migrations directory cannot be read', async ({ assert }) => {
  const root = await mkdtemp(join(tmpdir(), 'adonisjs-duplicate-request-guard-unreadable-'))
  try {
    // A file where the directory should be: readdir fails with ENOTDIR, not ENOENT.
    const migrationsPath = join(root, 'migrations')
    await writeFile(migrationsPath, '')
    let codemodsCreated = false
    const command = {
      app: { migrationsPath: () => migrationsPath, makePath: (name: string) => join(root, name) },
      logger: { info() {} },
      createCodemods: async () => {
        codemodsCreated = true
        return { makeUsingStub: async () => {} }
      },
    } as unknown as Configure

    await assert.rejects(() => configure(command), /ENOTDIR/)
    assert.isFalse(codemodsCreated)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test.group('configure with an existing matching migrations entry', () => {
  const NAME = '1_create_request_receipts_table.ts'

  async function run(prepare: (migrations: string, root: string) => Promise<void>): Promise<{
    root: string
    logged: string[]
    codemodsCreated: boolean
    run: () => Promise<void>
  }> {
    const root = await mkdtemp(join(tmpdir(), 'adonisjs-duplicate-request-guard-entry-'))
    const migrations = join(root, 'migrations')
    await mkdir(migrations)
    await prepare(migrations, root)
    const state = {
      root,
      logged: [] as string[],
      codemodsCreated: false,
      run: async () => {},
    }
    const command = {
      app: { migrationsPath: () => migrations, makePath: (name: string) => join(root, name) },
      logger: { info: (message: string) => state.logged.push(message) },
      createCodemods: async () => {
        state.codemodsCreated = true
        return { makeUsingStub: async () => {} }
      },
    } as unknown as Configure
    state.run = () => configure(command)
    return state
  }

  test('a regular file is left alone and skipped', async ({ assert }) => {
    const state = await run((migrations) => writeFile(join(migrations, NAME), ''))
    try {
      await state.run()
      assert.lengthOf(state.logged, 1)
      assert.isFalse(state.codemodsCreated)
    } finally {
      await rm(state.root, { recursive: true, force: true })
    }
  })

  test('a link to a regular file stops configure', async ({ assert }) => {
    const state = await run(async (migrations, root) => {
      await writeFile(join(root, 'real.ts'), '')
      await symlink(join(root, 'real.ts'), join(migrations, NAME))
    })
    try {
      const { files } = await sourceFiles(pathToFileURL(`${state.root}/`), './migrations', false)
      assert.lengthOf(files, 0)
      await assert.rejects(() => state.run(), new RegExp(`${NAME}.*not a regular file`))
      assert.lengthOf(state.logged, 0)
      assert.isFalse(state.codemodsCreated)
    } finally {
      await rm(state.root, { recursive: true, force: true })
    }
  })

  test('a directory with the migration name stops configure', async ({ assert }) => {
    const state = await run((migrations) => mkdir(join(migrations, NAME)))
    try {
      await assert.rejects(() => state.run(), new RegExp(`${NAME}.*not a regular file`))
      assert.isFalse(state.codemodsCreated)
      assert.lengthOf(state.logged, 0)
    } finally {
      await rm(state.root, { recursive: true, force: true })
    }
  })

  test('a broken link with the migration name stops configure', async ({ assert }) => {
    const state = await run((migrations, root) =>
      symlink(join(root, 'missing.ts'), join(migrations, NAME))
    )
    try {
      const { files } = await sourceFiles(pathToFileURL(`${state.root}/`), './migrations', false)
      assert.lengthOf(files, 0)
      await assert.rejects(() => state.run(), new RegExp(`${NAME}.*not a regular file`))
      assert.isFalse(state.codemodsCreated)
    } finally {
      await rm(state.root, { recursive: true, force: true })
    }
  })

  test('a link to a directory stops configure', async ({ assert }) => {
    const state = await run(async (migrations, root) => {
      await mkdir(join(root, 'dir'))
      await symlink(join(root, 'dir'), join(migrations, NAME))
    })
    try {
      await assert.rejects(() => state.run(), /not a regular file/)
      assert.isFalse(state.codemodsCreated)
    } finally {
      await rm(state.root, { recursive: true, force: true })
    }
  })
})
