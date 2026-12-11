import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync, watch } from 'node:fs'
import { delimiter, join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { test } from '@japa/runner'
import { repoRoot } from '../../bin/helpers/consumer/settings.ts'

const marker = (directory: string, name: string) => join(directory, name)
const execFileAsync = promisify(execFile)

test('an interrupted Docker create is found by invocation owner and removed', async ({
  assert,
}) => {
  const directory = await mkdtemp(join(tmpdir(), 'dedup-managed-pg-test-'))
  const fakeBin = join(directory, 'bin')
  const dockerScript = join(fakeBin, 'docker')
  const state = marker(directory, 'created-owner')
  const ready = marker(directory, 'create-started')
  const found = marker(directory, 'owner-found')
  const removed = marker(directory, 'container-removed')
  const started = marker(directory, 'container-started')
  await mkdir(fakeBin)
  await writeFile(
    dockerScript,
    `#!/usr/bin/env node
const { existsSync, readFileSync, unlinkSync, writeFileSync } = require('node:fs')
const args = process.argv.slice(2)
const state = process.env.FAKE_DOCKER_STATE
if (args[0] === 'image' && args[1] === 'inspect') process.exit(0)
if (args[0] === 'container' && args[1] === 'ls') {
  const owner = args.find((arg) => arg.startsWith('label=org.kevinjohn.request-dedup.consumer.invocation='))
  if (owner && existsSync(state) && readFileSync(state, 'utf8') === owner) {
    writeFileSync(process.env.FAKE_DOCKER_FOUND, owner)
    process.stdout.write('abcdef012345\\n')
  }
  process.exit(0)
}
if (args[0] === 'container' && args[1] === 'create') {
  const owner = args.find((arg) => arg.startsWith('org.kevinjohn.request-dedup.consumer.invocation='))
  writeFileSync(state, 'label=' + owner)
  writeFileSync(process.env.FAKE_DOCKER_READY, 'ready')
  process.stdout.write('abcdef012345\\n')
  setInterval(() => {}, 1000)
}
if (args[0] === 'container' && args[1] === 'start') {
  writeFileSync(process.env.FAKE_DOCKER_STARTED, 'started')
  process.exit(0)
}
if (args[0] === 'container' && args[1] === 'rm') {
  if (existsSync(state)) unlinkSync(state)
  writeFileSync(process.env.FAKE_DOCKER_REMOVED, 'removed')
  process.exit(0)
}
process.exit(2)
`,
    { mode: 0o700 }
  )
  await chmod(dockerScript, 0o700)

  const harnessUrl = pathToFileURL(join(repoRoot, 'bin/helpers/consumer/harness.ts')).href
  const managedUrl = pathToFileURL(join(repoRoot, 'bin/helpers/consumer/managed_postgres.ts')).href
  const script = `
import { installConsumerSignals, interruptionExitCode } from ${JSON.stringify(harnessUrl)}
import { withManagedPostgres } from ${JSON.stringify(managedUrl)}
installConsumerSignals()
try {
  await withManagedPostgres({ containerName: 'dedup-interrupt-test', port: '55451', user: 'test', database: 'test' }, async () => {})
  process.exitCode = 1
} catch {
  process.exitCode = interruptionExitCode() === 143 ? 0 : 1
}
`
  let child: ChildProcess | undefined
  let exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined
  let watcher: ReturnType<typeof watch> | undefined
  try {
    let markReady!: () => void
    let rejectReady!: (error: Error) => void
    const readyPromise = new Promise<void>((resolve, reject) => {
      markReady = resolve
      rejectReady = reject
    })
    watcher = watch(directory, (_event, fileName) => {
      if (fileName?.toString() === 'create-started') markReady()
    })
    child = spawn(
      process.execPath,
      ['--import=@poppinss/ts-exec', '--input-type=module', '-e', script],
      {
        cwd: repoRoot,
        detached: process.platform !== 'win32',
        env: {
          ...process.env,
          PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`,
          FAKE_DOCKER_STATE: state,
          FAKE_DOCKER_READY: ready,
          FAKE_DOCKER_FOUND: found,
          FAKE_DOCKER_REMOVED: removed,
          FAKE_DOCKER_STARTED: started,
        },
        stdio: 'ignore',
      }
    )
    exitPromise = new Promise((resolve, reject) => {
      child!.once('error', reject)
      child!.once('exit', (code, signal) => resolve({ code, signal }))
    })
    child.once('exit', (code) => {
      if (!existsSync(ready) && code !== null)
        rejectReady(new Error('Fake Docker did not reach create'))
    })

    let readinessTimeout: NodeJS.Timeout | undefined
    await Promise.race([
      readyPromise,
      new Promise<never>((_, reject) => {
        readinessTimeout = setTimeout(
          () => reject(new Error('Timed out waiting for fake Docker create')),
          10_000
        )
      }),
    ]).finally(() => {
      if (readinessTimeout) clearTimeout(readinessTimeout)
    })
    child.kill('SIGTERM')
    const exit = await exitPromise
    assert.equal(exit.code, 0)
    assert.isTrue(existsSync(found), 'cleanup must look up the immutable invocation owner')
    assert.isTrue(existsSync(removed), 'cleanup must remove the container despite interruption')
    assert.isFalse(existsSync(started), 'an interrupted create must not proceed to container start')
    assert.isFalse(existsSync(state))
  } finally {
    watcher?.close()
    if (child && child.exitCode === null && child.signalCode === null) {
      if (child.pid && process.platform !== 'win32') {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      } else child.kill('SIGKILL')
      await exitPromise?.catch(() => undefined)
    }
    await rm(directory, { recursive: true, force: true })
  }
})

test('the startup checkpoint observes a pending signal before Docker start', async ({ assert }) => {
  const harnessUrl = pathToFileURL(join(repoRoot, 'bin/helpers/consumer/harness.ts')).href
  const managedUrl = pathToFileURL(join(repoRoot, 'bin/helpers/consumer/managed_postgres.ts')).href
  const script = `
import { installConsumerSignals, interruptionExitCode } from ${JSON.stringify(harnessUrl)}
import { checkInterruptionBeforeContainerStart } from ${JSON.stringify(managedUrl)}
installConsumerSignals()
const checkpoint = checkInterruptionBeforeContainerStart()
process.emit('SIGTERM')
try {
  await checkpoint
  process.exitCode = 1
} catch {
  process.exitCode = interruptionExitCode() === 143 ? 0 : 1
}
`
  const child = spawn(
    process.execPath,
    ['--import=@poppinss/ts-exec', '--input-type=module', '-e', script],
    { cwd: repoRoot, stdio: 'ignore' }
  )
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => resolve({ code, signal }))
    }
  )
  assert.equal(exit.code, 0)
})

async function runManagedFailureProbe(fault: 'readiness' | 'cleanup') {
  const directory = await mkdtemp(join(tmpdir(), 'dedup-managed-pg-diagnostics-'))
  const fakeBin = join(directory, 'bin')
  const dockerScript = join(fakeBin, 'docker')
  const script = `
import { promises } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname } from 'node:path'
const fault = process.env.MANAGED_PG_FAULT
if (fault === 'cleanup') {
  const remove = promises.rm
  promises.rm = (path, options) => {
    if (dirname(path) === process.env.TMPDIR && basename(path).startsWith('request-dedup-pg-env-')) {
      return Promise.reject(new Error('private credential path'))
    }
    return remove(path, options)
  }
  syncBuiltinESMExports()
}
const { withManagedPostgres } = await import('./bin/helpers/consumer/managed_postgres.ts')
const { ConsumerCheckError, reportConsumerFailure } =
  await import('./bin/helpers/consumer/diagnostics.ts')
const { ConsumerProfileError } = await import('./bin/helpers/consumer/profile_error.ts')
if (fault === 'readiness') {
  const started = Date.now()
  let tick = 0
  Date.now = () => started + tick++ * 16_000
}
try {
  await withManagedPostgres(
    { containerName: 'dedup-diagnostics-test', port: '55451', user: 'test', database: 'test' },
    async () => {
      if (fault === 'cleanup') {
        throw new ConsumerProfileError('floor', new ConsumerCheckError('verify receipt replay', 'sqlite'))
      }
    }
  )
  throw new Error('Expected the managed PostgreSQL probe to fail')
} catch (error) {
  reportConsumerFailure(
    fault === 'readiness' ? 'managed PostgreSQL startup' : 'floor installed consumer',
    error
  )
}
`
  try {
    await mkdir(fakeBin)
    await writeFile(
      dockerScript,
      `#!/bin/sh
case "$1/$2" in
  container/create) printf '%s\n' abcdef012345 ;;
  container/rm) [ "$MANAGED_PG_FAULT" != cleanup ] || exit 19 ;;
  exec/*)
    case "$3" in
      pg_isready) [ "$MANAGED_PG_FAULT" != readiness ] || exit 126 ;;
      postgres) printf '%s\n' 'postgres (PostgreSQL) 16.15' ;;
      *) exit 99 ;;
    esac ;;
  container/ls|container/start|image/inspect) ;;
  *) exit 99 ;;
esac
`,
      { mode: 0o700 }
    )
    return await execFileAsync(
      process.execPath,
      ['--import=@poppinss/ts-exec', '--input-type=module', '-e', script],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`,
          TMPDIR: directory,
          MANAGED_PG_FAULT: fault,
        },
        timeout: 5_000,
      }
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('the readiness deadline reports the last PostgreSQL probe exit', async ({ assert }) => {
  const { stderr } = await runManagedFailureProbe('readiness')
  assert.equal(
    stderr.trim(),
    'Installed-consumer gate failed during managed PostgreSQL startup: PostgreSQL 16 readiness deadline expired (database=pg); exit 126'
  )
})

test('shared PostgreSQL cleanup failures keep their own context beside a profile failure', async ({
  assert,
}) => {
  const { stderr } = await runManagedFailureProbe('cleanup')
  assert.equal(
    stderr.trim(),
    'Installed-consumer gate failed during floor installed consumer: verify receipt replay (profile=floor, database=sqlite) | remove owned PostgreSQL container (database=pg); exit 19 | remove PostgreSQL credential directory (database=pg)'
  )
})
