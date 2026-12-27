import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@japa/runner'

const root = fileURLToPath(new URL('../../', import.meta.url))

test('a run with a passing, a skipped and a pending test fails', async ({ assert, cleanup }) => {
  const directory = await mkdtemp(join(root, 'tests/tooling/runner-probe-'))
  cleanup(() => rm(directory, { recursive: true, force: true }))
  const spec = join(directory, 'mixed-runner-probe.spec.ts')
  await writeFile(
    spec,
    [
      "import { test } from '@japa/runner'",
      "test('passing probe', () => {})",
      "test('skipped probe', () => {}).skip()",
      "test('pending probe')",
    ].join('\n')
  )
  const result = spawnSync(
    process.execPath,
    ['--import=@poppinss/ts-exec', 'bin/test.ts', `--files=${relative(root, spec)}`],
    { cwd: root, encoding: 'utf8' }
  )
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.include(result.stderr, 'Unexpected test results: 1 skipped, 1 todo')
}).timeout(30_000)
