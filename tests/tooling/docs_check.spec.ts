import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@japa/runner'
import { checkDocumentation } from '../../bin/docs_check.ts'
import { copyTrackedSource } from '../helpers/tracked_source.ts'

test('authored documentation checks pass in a source copy without generated API pages', async ({
  assert,
  cleanup,
}) => {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const source = await mkdtemp(join(os.tmpdir(), 'duplicate-request-guard-docs-'))
  cleanup(() => rm(source, { recursive: true, force: true }))

  const tracked = await copyTrackedSource(root, source)
  const markdown = tracked.filter((path) => path.endsWith('.md') && path !== 'CHANGELOG.md')
  await assert.rejects(() => stat(join(source, 'docs/reference/api')), /ENOENT/)
  assert.deepEqual(await checkDocumentation(source, markdown), [])
})

test.group('tracked source deleted from the working tree', () => {
  async function makeFixture(cleanup: (callback: () => Promise<void>) => void) {
    const directory = await mkdtemp(join(os.tmpdir(), 'duplicate-request-guard-docs-deletion-'))
    cleanup(() => rm(directory, { recursive: true, force: true }))
    const root = join(directory, 'repo')
    const source = join(directory, 'copy')
    await mkdir(root)
    await mkdir(source)
    await writeFile(join(root, 'README.md'), '# Retained\n')
    await writeFile(join(root, 'removed.md'), '# Removed\n')
    await writeFile(join(root, 'removed.ts'), 'export {}\n')
    execFileSync('git', ['init', '-q'], { cwd: root })
    execFileSync('git', ['add', '--', 'README.md', 'removed.md', 'removed.ts'], { cwd: root })
    await rm(join(root, 'removed.md'))
    await rm(join(root, 'removed.ts'))
    return { root, source }
  }

  test('automatic checking skips deleted inputs and reports retained broken links', async ({
    assert,
    cleanup,
  }) => {
    const { root } = await makeFixture(cleanup)
    await writeFile(join(root, 'README.md'), '[Deleted](removed.md)\n')
    await writeFile(join(root, 'untracked.md'), '[Missing](missing.md)\n')
    assert.deepEqual(await checkDocumentation(root), [
      { file: 'README.md', line: 1, message: 'Missing file: removed.md' },
      { file: 'untracked.md', line: 1, message: 'Missing file: missing.md' },
    ])
    assert.deepEqual(await checkDocumentation(root, ['removed.md']), [
      { file: 'removed.md', line: 1, message: 'Cannot read Markdown file: removed.md' },
    ])
  })

  test('the source copy omits deleted tracked files and retains surviving tracked files', async ({
    assert,
    cleanup,
  }) => {
    const { root, source } = await makeFixture(cleanup)
    await writeFile(join(root, 'untracked.md'), '# Untracked\n')
    assert.deepEqual(await copyTrackedSource(root, source), ['README.md'])
    assert.equal(await readFile(join(source, 'README.md'), 'utf8'), '# Retained\n')
    for (const path of ['removed.md', 'removed.ts', 'untracked.md']) {
      await assert.rejects(() => stat(join(source, path)), /ENOENT/)
    }
  })
})
