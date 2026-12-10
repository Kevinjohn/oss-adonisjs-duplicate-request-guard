import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  CheckOutput,
  planChangedChecks,
  type ChangedCheckStep,
  type ChangedFile,
} from './check_changed_plan.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const stepLimitMs = 15 * 60 * 1000
const termGraceMs = 5000
// The launcher owns separate CLI and test groups. Its EXIT trap may need to stop a child,
// discover the container, and remove it, each with a separate bounded cleanup interval.
const postgresCleanupGraceMs = 30000
const reapGraceMs = 5000
let active: ChildProcess | undefined
let activeOwnsPostgres = false
let interruptedBy: NodeJS.Signals | undefined
let interruptionCleanup: Promise<void> | undefined
const signalErrors: unknown[] = []
let abandonActive: ((error: unknown) => void) | undefined

function describeError(error: unknown): string {
  if (error instanceof AggregateError) {
    return [error.message, ...[...error.errors].map(describeError)].join('\n')
  }
  return error instanceof Error ? error.message : String(error)
}

function hasProcessGroup(groupId: number): boolean {
  try {
    process.kill(-groupId, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM') return true
    if (code === 'ESRCH') return false
    throw error
  }
}

function signalOwnedProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, signal)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
    return
  }
  if (child.exitCode === null && child.signalCode === null && !child.kill(signal)) {
    throw new Error(`Could not send ${signal} to the owned child process.`)
  }
}

function waitForOwnedProcessExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const poll = setInterval(() => {
      try {
        const exists =
          process.platform !== 'win32' && child.pid
            ? hasProcessGroup(child.pid)
            : child.exitCode === null && child.signalCode === null
        if (!exists) {
          clearInterval(poll)
          resolve(true)
        } else if (Date.now() >= deadline) {
          clearInterval(poll)
          resolve(false)
        }
      } catch (error) {
        clearInterval(poll)
        reject(error)
      }
    }, 40)
  })
}

async function terminateOwnedProcess(child: ChildProcess, graceMs = termGraceMs): Promise<void> {
  const failures: unknown[] = []
  try {
    signalOwnedProcess(child, 'SIGTERM')
  } catch (error) {
    failures.push(error)
  }

  let stopped = false
  try {
    stopped = await waitForOwnedProcessExit(child, graceMs)
  } catch (error) {
    failures.push(error)
  }
  if (!stopped) {
    try {
      signalOwnedProcess(child, 'SIGKILL')
    } catch (error) {
      failures.push(error)
    }
    try {
      stopped = await waitForOwnedProcessExit(child, reapGraceMs)
    } catch (error) {
      failures.push(error)
    }
    if (!stopped) failures.push(new Error('The owned process group did not exit after SIGKILL.'))
  }
  if (failures.length)
    throw new AggregateError(failures, 'Could not clean up the owned process group.')
}

function interrupt(signal: NodeJS.Signals): void {
  if (!interruptedBy) {
    interruptedBy = signal
    const child = active
    interruptionCleanup = child
      ? terminateOwnedProcess(child, activeOwnsPostgres ? postgresCleanupGraceMs : termGraceMs)
      : Promise.resolve()
    void interruptionCleanup.catch((error) => abandonActive?.(error))
    return
  }

  const child = active
  if (!child || activeOwnsPostgres) return
  try {
    signalOwnedProcess(child, 'SIGKILL')
  } catch (error) {
    signalErrors.push(error)
  }
}

// Keep the first signal's exit code while cleanup observes the owned process group.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => interrupt(signal))
}

function exitForInvalidInvocation(message: string): never {
  console.error(`[check:changed] ${message}`)
  process.exit(2)
}

function runGit(commandArguments: string[]): string {
  const result = spawnSync('git', commandArguments, { cwd: root, encoding: 'utf8' })
  if (result.status !== 0)
    exitForInvalidInvocation(`git ${commandArguments.join(' ')} failed: ${result.stderr.trim()}`)
  return result.stdout
}

function listChangedFiles(base: string): ChangedFile[] {
  const mergeBase = runGit(['merge-base', base, 'HEAD']).trim()
  const tracked = runGit(['diff', '--name-status', '--no-renames', '-z', mergeBase]).split('\0')
  const changes: ChangedFile[] = []
  for (let index = 0; index + 1 < tracked.length; index += 2) {
    changes.push({ path: tracked[index + 1], deleted: tracked[index] === 'D' })
  }
  for (const path of runGit(['ls-files', '--others', '--exclude-standard', '-z']).split('\0')) {
    if (path) changes.push({ path, deleted: false })
  }
  return changes
}

/** Run one step in its own process group so an interrupt can stop descendants too. */
function runCheckStep(
  step: ChangedCheckStep
): Promise<{ status: number | null; output: string; testCount: number; cleanupError?: unknown }> {
  return new Promise((resolve) => {
    // Give the resource owner the signal directly instead of depending on pnpm to forward it.
    const [executable, ...args] = step.ownsPostgresContainer
      ? ['bash', 'bin/pg.sh', 'test', ...step.command.slice(2)]
      : step.command
    const child = spawn(executable, args, {
      cwd: root,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    active = child
    activeOwnsPostgres = step.ownsPostgresContainer === true
    const output = new CheckOutput()
    let spawnError: Error | undefined
    let timedOut = false
    child.stdout.setEncoding('utf8').on('data', (chunk) => output.append(chunk, 'stdout'))
    child.stderr.setEncoding('utf8').on('data', (chunk) => output.append(chunk, 'stderr'))
    const timer = setTimeout(() => {
      timedOut = true
      output.append(`\n[check:changed] stopped after ${stepLimitMs / 60000} minutes\n`)
      if (step.ownsPostgresContainer) {
        void terminateOwnedProcess(child, postgresCleanupGraceMs).then(
          () => releaseChild(),
          (error) => releaseChild(error)
        )
        return
      }
      let signalError: unknown
      try {
        signalOwnedProcess(child, 'SIGKILL')
      } catch (error) {
        signalError = error
        output.append(`[check:changed] timeout cleanup failed: ${describeError(error)}\n`)
      }
      void waitForOwnedProcessExit(child, reapGraceMs).then(
        (stopped) =>
          releaseChild(
            signalError ??
              (stopped
                ? undefined
                : new Error('The owned process group did not exit after SIGKILL.'))
          ),
        (error) => releaseChild(signalError ?? error)
      )
    }, stepLimitMs)
    child.once('error', (error) => {
      spawnError = error
    })
    let settled = false
    const releaseChild = (error?: unknown) => {
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
      void finishCheckStep(null, null, error)
    }
    abandonActive = (error) => {
      if (!timedOut) releaseChild(error)
    }
    const finishCheckStep = async (
      status: number | null,
      signal: NodeJS.Signals | null,
      terminalError?: unknown
    ) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      let cleanupError: unknown = terminalError
      if (interruptedBy && interruptionCleanup) {
        try {
          await interruptionCleanup
        } catch (error) {
          cleanupError ??= error
        }
      }
      if (active === child) {
        active = undefined
        activeOwnsPostgres = false
      }
      abandonActive = undefined
      if (spawnError) output.append(`\n[check:changed] spawn failed: ${spawnError.message}\n`)
      if (cleanupError !== undefined) {
        output.append(`\n[check:changed] cleanup failed: ${describeError(cleanupError)}\n`)
      }
      resolve({ status: timedOut || signal ? null : status, ...output.finish(), cleanupError })
    }
    child.once('close', (status, signal) => {
      // A timed-out child can close while descendants in its process group are still running.
      if (!timedOut) void finishCheckStep(status, signal)
    })
  })
}

const flags = process.argv.slice(2).filter((arg) => arg.startsWith('-'))
const commandArguments = process.argv.slice(2).filter((arg) => !arg.startsWith('-'))
if (commandArguments.length > 1 || flags.some((flag) => flag !== '--static'))
  exitForInvalidInvocation('Use pnpm check:changed [--static] [base]')
if (Number(process.versions.node.split('.')[0]) !== 24) {
  exitForInvalidInvocation(`Use Node 24 (found ${process.version}); run nvm use`)
}
const base = commandArguments[0] ?? 'origin/main'
if (
  spawnSync('git', ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], { cwd: root }).status
)
  exitForInvalidInvocation(`Unknown base ref ${base}`)

const changes = listChangedFiles(base)
console.log(`[check:changed] ${changes.length} changed files since the merge-base with ${base}`)
let hasFailedCheck = false
for (const step of planChangedChecks(changes, {
  static: flags.includes('--static'),
  postgresSpecAvailable: existsSync(new URL('../tests/postgres.spec.ts', import.meta.url)),
})) {
  if (interruptedBy) break
  if ('skip' in step) {
    console.log(`skip ${step.label} (${step.skip})`)
    continue
  }
  const { status, output, testCount, cleanupError } = await runCheckStep(step)
  const tests = step.countsTests ? testCount : undefined
  const problem =
    status !== 0
      ? `exit ${status ?? 'killed'}`
      : interruptedBy
        ? `interrupted by ${interruptedBy}`
        : step.requiresTests && tests === 0
          ? 'no tests executed'
          : undefined
  if (problem) {
    hasFailedCheck = true
    console.log(`fail ${step.label} (${problem}): ${step.command.join(' ')}`)
    console.log(output.trimEnd().split('\n').slice(-40).join('\n'))
    if (cleanupError !== undefined) break
  } else {
    console.log(`pass ${step.label}${tests === undefined ? '' : ` (${tests} tests)`}`)
  }
}
for (const error of signalErrors) {
  hasFailedCheck = true
  console.error(`[check:changed] signal escalation failed: ${describeError(error)}`)
}
if (interruptedBy && interruptionCleanup) {
  try {
    await interruptionCleanup
  } catch (error) {
    hasFailedCheck = true
    console.error(`[check:changed] cleanup failed: ${describeError(error)}`)
  }
}
process.exitCode =
  interruptedBy === 'SIGINT' ? 130 : interruptedBy === 'SIGTERM' ? 143 : hasFailedCheck ? 1 : 0
