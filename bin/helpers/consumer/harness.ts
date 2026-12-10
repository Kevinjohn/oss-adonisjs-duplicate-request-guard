/*
 * @kevinjohn/adonisjs-request-deduplication
 *
 * (c) 2026 Kevinjohn Gallagher
 *
 * For the full copyright and license information, please view the LICENSE.md
 * file that was distributed with this source code.
 */

import { spawnSync } from 'node:child_process'
import { relative } from 'node:path'
import { repoRoot } from './settings.ts'

function redact(value: unknown, environment: NodeJS.ProcessEnv) {
  const password = environment.DB_PASSWORD
  return password ? String(value).split(password).join('[REDACTED]') : String(value)
}

const signalExitCodes = { SIGINT: 130, SIGTERM: 143 } as const
let interruptedBy: keyof typeof signalExitCodes | undefined

/**
 * The first SIGINT or SIGTERM stops the run at its next command, so the callers' cleanup still
 * drops the schema and stops an owned cluster. A second signal exits without cleanup once the
 * running command returns; a terminal's Ctrl-C also reaches that command and ends it.
 */
let signalsReceived = 0
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    interruptedBy ??= signal
    if (++signalsReceived > 1) process.exit(signalExitCodes[interruptedBy])
  })
}

/** The exit code for the signal that interrupted the run, if any. */
export function interruptionExitCode() {
  return interruptedBy && signalExitCodes[interruptedBy]
}

type CommandOptions = {
  command: string
  args: string[]
  cwd: string
  environment?: NodeJS.ProcessEnv
  /** Cleanup commands still run after an interruption. */
  cleanup?: boolean
}

/** Run one command and retain its useful output in the consumer-gate log. */
export function runCommand({
  command,
  args,
  cwd,
  environment = process.env,
  cleanup = false,
}: CommandOptions) {
  const label = `${command} ${args.join(' ')}`
  const stopIfInterrupted = () => {
    if (interruptedBy && !cleanup) throw new Error(`${label} interrupted by ${interruptedBy}`)
  }
  stopIfInterrupted()
  console.log(`\n[${relative(repoRoot, cwd) || '.'}] $ ${label}`)
  const result = spawnSync(command, args, {
    cwd,
    env: environment,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  const output = [result.stdout, result.stderr].filter(Boolean).join('')
  if (output) console.log(redact(output, environment).trimEnd())
  // A terminal signal reaches the child too; record it before this run's handler is dispatched.
  // Shell scripts that trap the signal exit with 128 plus its number instead.
  if (result.signal === 'SIGINT' || result.status === 130) interruptedBy ??= 'SIGINT'
  if (result.signal === 'SIGTERM' || result.status === 143) interruptedBy ??= 'SIGTERM'
  stopIfInterrupted()
  if (result.error || result.status !== 0) {
    throw new Error(
      `${label} failed (${result.status ?? 'could not start'}): ${redact(result.error?.message ?? output.slice(-6000), environment)}`
    )
  }
  return result.stdout
}
