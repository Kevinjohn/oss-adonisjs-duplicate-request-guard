import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '@japa/runner'

test.group('Packed package files', () => {
  if (!process.env.TEST_BUILT_EXPORTS) return

  test('packs only the build and required package metadata', async ({ assert }) => {
    const destination = await mkdtemp(join(tmpdir(), 'request-dedup-built-exports-'))
    try {
      const pack = spawnSync('pnpm', ['pack', '--pack-destination', destination], {
        cwd: new URL('..', import.meta.url),
        encoding: 'utf8',
      })
      assert.equal(pack.status, 0, `${pack.stdout}\n${pack.stderr}`)
      const entries = await readdir(destination)
      const [archive] = entries.filter((file) => file.endsWith('.tgz'))
      assert.isDefined(archive)
      const listing = spawnSync('tar', ['-tzf', join(destination, archive)], {
        encoding: 'utf8',
      })
      assert.equal(listing.status, 0, listing.stderr)
      const files = listing.stdout
        .split('\n')
        .filter(Boolean)
        .map((file) => file.replace(/^package\//, ''))
      const metadata = JSON.parse(
        await readFile(new URL('../package.json', import.meta.url), 'utf8')
      )
      assert.include(files, 'package.json')
      assert.include(files, 'README.md')
      assert.include(files, 'LICENSE.md')
      assert.include(files, 'build/index.js')
      assert.include(files, 'build/index.d.ts')
      assert.include(files, 'build/src/types.js')
      assert.include(files, 'build/src/types.d.ts')
      assert.include(files, 'build/stubs/main.js')
      assert.include(files, 'build/stubs/make/migration/create_request_receipts_table.stub')
      assert.isTrue(
        files.every(
          (file) =>
            ['package.json', 'README.md', 'LICENSE.md'].includes(file) || file.startsWith('build/')
        )
      )
      assert.deepEqual(metadata.files[0], 'build')
      assert.notInclude(files, 'build/bin/test_consumer.js')
      assert.notInclude(files, 'build/tests/execute.spec.js')
      assert.isFalse(files.some((file) => /^build\/(?:bin|tests)\//.test(file)))
      assert.isTrue(files.some((file) => /^build\/.*\.d\.ts$/.test(file)))
    } finally {
      await rm(destination, { recursive: true, force: true })
    }
  })
})
