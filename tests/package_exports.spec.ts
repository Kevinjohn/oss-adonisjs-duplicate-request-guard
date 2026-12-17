import { access, readFile, readdir } from 'node:fs/promises'
import { test } from '@japa/runner'

const packageName = '@kevinjohn/adonisjs-request-deduplication'

test.group('Package exports', () => {
  test('declares only built public entrypoints', async ({ assert }) => {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    assert.deepEqual(manifest.exports, {
      '.': './build/index.js',
      './types': './build/src/types.js',
    })
    assert.equal(manifest.files[0], 'build')
    assert.isTrue(manifest.files.includes('!build/bin'))
    assert.isTrue(manifest.files.includes('!build/tests'))
  })

  if (!process.env.TEST_BUILT_EXPORTS) return

  test('build excludes tests and tooling directories', async ({ assert }) => {
    const entries = await readdir(new URL('../build/', import.meta.url))
    for (const directory of ['tests', 'bin']) assert.notInclude(entries, directory)
  })

  test('loads each built export and its declaration file', async ({ assert }) => {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    for (const [subpath, target] of Object.entries(manifest.exports) as [string, string][]) {
      const builtPath = new URL(`../${target.replace('./', '')}`, import.meta.url)
      const declarationPath = new URL(
        target.replace(/\.js$/, '.d.ts').replace('./', '../'),
        import.meta.url
      )
      await access(builtPath)
      await import(builtPath.href)
      await readFile(declarationPath)
      if (subpath === '.') {
        const api = await import(builtPath.href)
        assert.isFunction(api.configure)
        assert.isFunction(api.requestDeduplicator.execute)
        assert.isString(api.RECEIPTS_TABLE)
      }
    }
    const typeExports = await import(`${packageName}/types`)
    assert.isNotNull(typeExports)
  })

  test('rejects package internals through the export map', async ({ assert }) => {
    let failure: unknown
    try {
      await import(`${packageName}/src/receipts.js`)
    } catch (error) {
      failure = error
    }
    if (typeof failure !== 'object' || failure === null) {
      throw new Error('The unexported package path unexpectedly resolved')
    }
    assert.equal(Reflect.get(failure, 'code'), 'ERR_PACKAGE_PATH_NOT_EXPORTED')
  })
})
