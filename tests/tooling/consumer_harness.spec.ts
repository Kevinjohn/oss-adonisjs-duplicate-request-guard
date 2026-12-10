import { test } from '@japa/runner'
import { repoRoot } from '../../bin/helpers/consumer/settings.ts'
import { runCommand } from '../../bin/helpers/consumer/harness.ts'

test('a timed-out child that ignores TERM is killed after the grace period', async ({ assert }) => {
  const started = Date.now()
  await assert.rejects(
    () =>
      runCommand({
        command: process.execPath,
        args: ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
        cwd: repoRoot,
        timeoutMs: 50,
        terminationGraceMs: 50,
      }),
    /timeout or output limit/
  )
  assert.isBelow(Date.now() - started, 2_000)
})
