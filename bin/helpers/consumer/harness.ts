/*
 * @kevinjohn/adonisjs-request-deduplication
 *
 * (c) 2026 Kevinjohn Gallagher
 *
 * For the full copyright and license information, please view the LICENSE.md
 * file that was distributed with this source code.
 */

import { spawn, type ChildProcess } from 'node:child_process'

const signalExitCodes = { SIGINT: 130, SIGTERM: 143 } as const
let interruptedBy: keyof typeof signalExitCodes | undefined
const activeChildren = new Set<ChildProcess>()
const activeTerminations = new Map<ChildProcess, Promise<void>>()
const terminationHandlers = new WeakMap<ChildProcess, (error?: unknown) => void>()

function hasProcessGroup(groupId: number) {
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

async function waitForProcessGroupExit(groupId: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!hasProcessGroup(groupId)) return true
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  return !hasProcessGroup(groupId)
}

async function terminateOwnedChild(child: ChildProcess, graceMs: number) {
  if (!child.pid) return
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      if (process.platform !== 'win32') process.kill(-child.pid!, signal)
      else child.kill(signal)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  if (process.platform !== 'win32' && !hasProcessGroup(child.pid)) return
  if (process.platform === 'win32' && (child.exitCode !== null || child.signalCode !== null)) return
  signalGroup('SIGTERM')
  const stopped =
    process.platform === 'win32'
      ? await Promise.race([
          new Promise<boolean>((resolve) => child.once('close', () => resolve(true))),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), graceMs)),
        ])
      : await waitForProcessGroupExit(child.pid, graceMs)
  if (stopped) return
  signalGroup('SIGKILL')
  const reaped =
    process.platform === 'win32'
      ? await Promise.race([
          new Promise<boolean>((resolve) => child.once('close', () => resolve(true))),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
        ])
      : await waitForProcessGroupExit(child.pid, 5_000)
  if (!reaped) throw new Error('The owned child process group did not exit after SIGKILL.')
}

function terminateChild(child: ChildProcess, graceMs = 5_000) {
  const existing = activeTerminations.get(child)
  if (existing) return existing
  const termination = terminateOwnedChild(child, graceMs)
  activeTerminations.set(child, termination)
  void termination.then(
    () => terminationHandlers.get(child)?.(),
    (error: unknown) => terminationHandlers.get(child)?.(error)
  )
  return termination
}

/** Register signals only for the executable that owns consumer cleanup. */
export function installConsumerSignals() {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      interruptedBy ??= signal
      for (const child of activeChildren) void terminateChild(child)
    })
  }
}

/** The exit code for the signal that interrupted the run, if any. */
export function interruptionExitCode() {
  return interruptedBy && signalExitCodes[interruptedBy]
}

/** Abort readiness polling after a signal while leaving the caller's cleanup path available. */
export function throwIfInterrupted() {
  if (interruptedBy) {
    throw new ConsumerCommandError({ status: null, signal: interruptedBy }, 'interrupted')
  }
}

export type CommandOptions = {
  command: string
  args: string[]
  cwd: string
  environment?: NodeJS.ProcessEnv
  /** Cleanup commands still run after an interruption. */
  cleanup?: boolean
  timeoutMs?: number
  terminationGraceMs?: number
  captureStderr?: boolean
}

export type CommandOutcome = {
  status: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  error?: Error
  cleanupError?: unknown
}

type CommandStopReason = 'deadline expired' | 'stdout limit exceeded' | 'interrupted'
type CommandExit = Pick<CommandOutcome, 'status' | 'signal'>

/** An outcome that is safe to log without the command, arguments, or underlying error. */
export class ConsumerCommandError extends Error {
  readonly status: number | null

  constructor(
    { status, signal }: CommandExit,
    readonly reason?: CommandStopReason,
    readonly cleanupFailed = false
  ) {
    const outcome = status !== null ? `exit ${status}` : signal && `signal ${signal}`
    const details = [reason, cleanupFailed && 'could not confirm process-group cleanup', outcome]
    super(details.filter(Boolean).join(', ') || 'could not start')
    this.status = status
  }

  /** Only a regular subprocess exit can carry a fixture check code. */
  get normalExitCode() {
    return this.reason || this.cleanupFailed ? null : this.status
  }
}

/** Run one bounded command without logging potentially sensitive child output. */
export async function runCommandOutcome({
  command,
  args,
  cwd,
  environment = process.env,
  cleanup = false,
  timeoutMs = 10 * 60 * 1000,
  terminationGraceMs = 5_000,
  captureStderr = false,
}: CommandOptions): Promise<CommandOutcome> {
  if (!cleanup) throwIfInterrupted()
  let stopReason: CommandStopReason | undefined
  const result = await new Promise<CommandOutcome>((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: environment,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (!cleanup) activeChildren.add(child)
    let stdout = ''
    let stderr = ''
    let outputSize = 0
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      outputSize += Buffer.byteLength(chunk)
      if (outputSize > 16 * 1024 * 1024) {
        stopReason ??= 'stdout limit exceeded'
        void terminateChild(child, terminationGraceMs)
      } else stdout += chunk
    })
    if (captureStderr) {
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-16 * 1024)
      })
    } else child.stderr.resume()
    const timer = setTimeout(() => {
      stopReason ??= 'deadline expired'
      void terminateChild(child, terminationGraceMs)
    }, timeoutMs)
    let settled = false
    const finish = (outcome: CommandOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      activeChildren.delete(child)
      activeTerminations.delete(child)
      terminationHandlers.delete(child)
      resolve(outcome)
    }
    terminationHandlers.set(child, (cleanupError) => {
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
      finish({ status: child.exitCode, signal: child.signalCode, stdout, stderr, cleanupError })
    })
    child.once('error', (error) => finish({ status: null, signal: null, stdout, stderr, error }))
    child.once('close', (status, signal) => {
      clearTimeout(timer)
      const termination = activeTerminations.get(child)
      if (!termination) {
        finish({ status, signal, stdout, stderr })
        return
      }
      void termination.then(
        () => finish({ status, signal, stdout, stderr }),
        (cleanupError: unknown) => finish({ status, signal, stdout, stderr, cleanupError })
      )
    })
  })
  if (interruptedBy && !cleanup) stopReason ??= 'interrupted'
  if (result.cleanupError || stopReason) {
    throw new ConsumerCommandError(result, stopReason, Boolean(result.cleanupError))
  }
  return result
}

/** Run a command that must exit successfully. */
export async function runCommand(options: CommandOptions): Promise<string> {
  const result = await runCommandOutcome(options)
  if (result.error || result.status !== 0) {
    throw new ConsumerCommandError(result)
  }
  return result.stdout
}
