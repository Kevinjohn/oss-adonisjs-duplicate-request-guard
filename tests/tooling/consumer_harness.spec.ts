import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '@japa/runner'
import { repoRoot } from '../../bin/helpers/consumer/settings.ts'
import { runCommand } from '../../bin/helpers/consumer/harness.ts'

test('a command that exits zero on TERM still fails when its deadline expires', async ({
  assert,
}) => {
  const directory = await mkdtemp(join(tmpdir(), 'dedup-termination-'))
  const marker = join(directory, 'handled-term')
  const script = `
    const { writeFileSync } = require('node:fs')
    process.on('SIGTERM', () => {
      writeFileSync(process.argv[1], 'term')
      process.exit(0)
    })
    setInterval(() => {}, 1000)
  `
  try {
    await assert.rejects(
      () =>
        runCommand({
          command: process.execPath,
          args: ['-e', script, marker],
          cwd: repoRoot,
          timeoutMs: 600,
          terminationGraceMs: 100,
        }),
      /timeout or output limit/
    )
    assert.equal(await readFile(marker, 'utf8'), 'term')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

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

test('a descendant with independent stdio is reaped after its parent exits on TERM', async ({
  assert,
}) => {
  const started = Date.now()
  await assert.rejects(
    () =>
      runCommand({
        command: process.execPath,
        args: [
          '-e',
          "const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)\"], { stdio: 'ignore' }); setInterval(() => {}, 1000)",
        ],
        cwd: repoRoot,
        timeoutMs: 400,
        terminationGraceMs: 100,
      }),
    /timeout or output limit/
  )
  assert.isAtLeast(Date.now() - started, 480)
  assert.isBelow(Date.now() - started, 2_000)
})
