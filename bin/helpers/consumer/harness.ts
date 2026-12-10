/*
 * @kevinjohn/adonisjs-request-deduplication
 *
 * (c) 2026 Kevinjohn Gallagher
 *
 * For the full copyright and license information, please view the LICENSE.md
 * file that was distributed with this source code.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { relative } from 'node:path'
import { repoRoot } from './settings.ts'

const signalExitCodes = { SIGINT: 130, SIGTERM: 143 } as const
let interruptedBy: keyof typeof signalExitCodes | undefined
const activeChildren = new Set<ChildProcess>()

async function terminateChild(child: ChildProcess, graceMs = 5_000) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      if (process.platform !== 'win32') process.kill(-child.pid!, signal)
      else child.kill(signal)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  signalGroup('SIGTERM')
  let deadline: NodeJS.Timeout | undefined
  const stopped = await Promise.race([
    new Promise<boolean>((resolve) => child.once('close', () => resolve(true))),
    new Promise<boolean>((resolve) => {
      deadline = setTimeout(() => resolve(false), graceMs)
    }),
  ])
  if (deadline) clearTimeout(deadline)
  if (!stopped) signalGroup('SIGKILL')
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    interruptedBy ??= signal
    for (const child of activeChildren) void terminateChild(child)
  })
}

/** The exit code for the signal that interrupted the run, if any. */
export function interruptionExitCode() {
  return interruptedBy && signalExitCodes[interruptedBy]
}

/** Abort readiness polling after a signal while leaving the caller's cleanup path available. */
export function throwIfInterrupted() {
  if (interruptedBy) throw new Error(`Consumer gate interrupted by ${interruptedBy}`)
}

type CommandOptions = {
  command: string
  args: string[]
  cwd: string
  environment?: NodeJS.ProcessEnv
  /** Cleanup commands still run after an interruption. */
  cleanup?: boolean
  timeoutMs?: number
  terminationGraceMs?: number
}

/** Run one bounded command without logging potentially sensitive child output. */
export async function runCommand({
  command,
  args,
  cwd,
  environment = process.env,
  cleanup = false,
  timeoutMs = 10 * 60 * 1000,
  terminationGraceMs = 5_000,
}: CommandOptions): Promise<string> {
  const label = `${command} ${args.join(' ')}`
  const stopIfInterrupted = () => {
    if (interruptedBy && !cleanup) throw new Error(`${label} interrupted by ${interruptedBy}`)
  }
  stopIfInterrupted()
  console.log(`\n[${relative(repoRoot, cwd) || '.'}] $ ${label}`)
  let timedOut = false
  const result = await new Promise<{
    status: number | null
    signal: NodeJS.Signals | null
    stdout: string
    error?: Error
  }>((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: environment,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    activeChildren.add(child)
    let stdout = ''
    let outputSize = 0
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      outputSize += Buffer.byteLength(chunk)
      if (outputSize > 16 * 1024 * 1024) {
        timedOut = true
        void terminateChild(child, terminationGraceMs)
      } else stdout += chunk
    })
    child.stderr.resume()
    const timer = setTimeout(() => {
      timedOut = true
      void terminateChild(child, terminationGraceMs)
    }, timeoutMs)
    child.once('error', (error) => {
      clearTimeout(timer)
      activeChildren.delete(child)
      resolve({ status: null, signal: null, stdout, error })
    })
    child.once('close', (status, signal) => {
      clearTimeout(timer)
      activeChildren.delete(child)
      resolve({ status, signal, stdout })
    })
  })
  // Shell scripts that trap a terminal signal exit with 128 plus its number.
  if (result.signal === 'SIGINT' || result.status === 130) interruptedBy ??= 'SIGINT'
  if (result.signal === 'SIGTERM' || result.status === 143) interruptedBy ??= 'SIGTERM'
  stopIfInterrupted()
  if (result.error || result.status !== 0) {
    throw new Error(
      `${label} failed (${result.status ?? 'could not start'}${result.signal ? `, ${result.signal}` : ''}${timedOut ? ', timeout or output limit' : ''})`,
      { cause: result.error }
    )
  }
  return result.stdout
}
