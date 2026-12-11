import { ok, rejects } from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '@japa/runner'
import { repoRoot } from '../../bin/helpers/consumer/settings.ts'
import { type CommandOptions, runCommand } from '../../bin/helpers/consumer/harness.ts'
import { isAlive, isGone, waitForFile } from './child_process.ts'

async function expireCommandAfterReadiness(options: CommandOptions, ready: string) {
  const timeoutMs = 5_000
  const schedule = globalThis.setTimeout
  let expire: (() => void) | undefined
  // Capture this command's deadline while keeping the real timer as a cleanup fallback.
  globalThis.setTimeout = ((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay === timeoutMs) expire = () => callback(...args)
    return schedule(callback, delay, ...args)
  }) as typeof setTimeout
  let command: Promise<string>
  try {
    command = runCommand({ ...options, timeoutMs })
  } finally {
    globalThis.setTimeout = schedule
  }
  let settled = false
  const finished = command.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    }
  )
  try {
    ok(expire, 'The harness must register its command deadline')
    await waitForFile(ready, 3_000)
  } catch (error) {
    if (!settled) expire?.()
    await finished
    throw error
  }
  if (!settled) expire()
  return command
}

test('a command that exits zero on TERM still fails when its deadline expires', async ({
  assert,
}) => {
  const directory = await mkdtemp(join(tmpdir(), 'dedup-termination-'))
  const ready = join(directory, 'ready')
  const marker = join(directory, 'handled-term')
  const script = `
    const { writeFileSync } = require('node:fs')
    process.on('SIGTERM', () => {
      writeFileSync(process.argv[2], 'term')
      process.exit(0)
    })
    writeFileSync(process.argv[1], 'ready')
    setInterval(() => {}, 1000)
  `
  try {
    await assert.rejects(
      () =>
        expireCommandAfterReadiness(
          {
            command: process.execPath,
            args: ['-e', script, ready, marker],
            cwd: repoRoot,
            terminationGraceMs: 100,
          },
          ready
        ),
      /deadline expired, exit 0/
    )
    assert.equal(await readFile(marker, 'utf8'), 'term')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a timed-out child that ignores TERM is killed after the grace period', async ({ assert }) => {
  const directory = await mkdtemp(join(tmpdir(), 'dedup-termination-'))
  const ready = join(directory, 'ready')
  const script = `
    process.on('SIGTERM', () => {})
    require('node:fs').writeFileSync(process.argv[1], 'ready')
    setInterval(() => {}, 1000)
  `
  try {
    await assert.rejects(
      () =>
        expireCommandAfterReadiness(
          {
            command: process.execPath,
            args: ['-e', script, ready],
            cwd: repoRoot,
            terminationGraceMs: 50,
          },
          ready
        ),
      /deadline expired, signal SIGKILL/
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a descendant with independent stdio is reaped after its parent exits on TERM', async ({
  assert,
}) => {
  const directory = await mkdtemp(join(tmpdir(), 'dedup-termination-'))
  const ready = join(directory, 'ready')
  const descendant = `
    process.on('SIGTERM', () => {})
    const { renameSync, writeFileSync } = require('node:fs')
    setTimeout(() => {
      writeFileSync(process.argv[1] + '.fallback', 'watchdog exit')
      process.exit(0)
    }, 5_000).unref()
    const staged = process.argv[1] + '.tmp'
    writeFileSync(staged, String(process.pid), { flag: 'wx' })
    renameSync(staged, process.argv[1])
    setInterval(() => {}, 1000)
  `
  const parent = `
    require('node:child_process').spawn(process.execPath,
      ['-e', ${JSON.stringify(descendant)}, process.argv[1]], { stdio: 'ignore' })
    setInterval(() => {}, 1000)
  `
  let liveDescendant: number | undefined
  try {
    await assert.rejects(
      () =>
        expireCommandAfterReadiness(
          {
            command: process.execPath,
            args: ['-e', parent, ready],
            cwd: repoRoot,
            terminationGraceMs: 100,
          },
          ready
        ),
      /deadline expired, signal SIGTERM/
    )
    const pid = Number(await readFile(ready, 'utf8'))
    assert.isTrue(Number.isInteger(pid) && pid > 0)
    if (await isAlive(pid)) liveDescendant = pid
    assert.isUndefined(liveDescendant)
    assert.isFalse(existsSync(`${ready}.fallback`), 'the supervisor must reap the descendant')
  } finally {
    if (liveDescendant) await isGone(liveDescendant, 5_000)
    await rm(directory, { recursive: true, force: true })
  }
})

test('a command exceeding the output limit retains the exit without treating it as normal', async () => {
  const command = `
    process.on('SIGTERM', () => process.exit(22))
    process.stdout.write(Buffer.alloc(17 * 1024 * 1024))
    setInterval(() => {}, 1000)
  `
  await rejects(
    () =>
      runCommand({
        command: process.execPath,
        args: ['-e', command],
        cwd: repoRoot,
        timeoutMs: 5_000,
      }),
    { message: 'stdout limit exceeded, exit 22', status: 22, normalExitCode: null }
  )
})
