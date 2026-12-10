import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@japa/runner'
import { checkDocumentation } from '../../bin/docs_check.ts'

test('authored documentation checks pass in a source copy without generated API pages', async ({
  assert,
  cleanup,
}) => {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const source = await mkdtemp(join(os.tmpdir(), 'duplicate-request-guard-docs-'))
  cleanup(() => rm(source, { recursive: true, force: true }))

  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
  for (const path of tracked) {
    const target = join(source, path)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(join(root, path), target)
  }

  const markdown = tracked.filter((path) => path.endsWith('.md') && path !== 'CHANGELOG.md')
  await assert.rejects(() => stat(join(source, 'docs/reference/api')), /ENOENT/)
  assert.deepEqual(await checkDocumentation(source, markdown), [])
})
