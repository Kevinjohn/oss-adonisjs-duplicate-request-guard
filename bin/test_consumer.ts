#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { runConsumerApp } from './helpers/consumer/consumer_app.ts'
import { interruptionExitCode, runCommand } from './helpers/consumer/harness.ts'
import {
  databases,
  externalPostgres,
  profiles,
  repoRoot,
  tempRoot,
} from './helpers/consumer/settings.ts'

function makeEnvironment(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DB_CONTAINER: process.env.DB_CONTAINER ?? 'request-dedup-pg16',
    DB_PORT: process.env.DB_PORT ?? '55433',
  }
}

async function packCandidate() {
  runCommand({ command: 'pnpm', args: ['build'], cwd: repoRoot })
  const destination = join(tempRoot, 'package')
  await mkdir(destination)
  runCommand({ command: 'pnpm', args: ['pack', '--pack-destination', destination], cwd: repoRoot })
  const entries = await readdir(destination)
  const archives = entries.filter((name) => name.endsWith('.tgz'))
  if (archives.length !== 1)
    throw new Error(`Expected one package archive; found ${archives.length}`)
  return join(destination, archives[0])
}

const environment = makeEnvironment()
const postgres = { owned: false }

function startPostgres() {
  if (!databases.includes('pg') || externalPostgres) return
  const result = spawnSync(
    'docker',
    ['inspect', environment.DB_CONTAINER!, '--format', '{{.State.Running}}'],
    {
      encoding: 'utf8',
    }
  )
  if (result.status === 0) {
    throw new Error(
      `PostgreSQL container ${environment.DB_CONTAINER} already exists; refusing to reuse it`
    )
  }
  runCommand({
    command: 'bash',
    args: ['bin/pg.sh', 'start'],
    cwd: repoRoot,
    environment,
  })
  postgres.owned = true
}

try {
  const archive = await packCandidate()
  startPostgres()
  for (const profile of profiles) {
    const result = await runConsumerApp(archive, profile)
    console.log(`\nInstalled-consumer gate passed (${profile}: ${databases.join(', ')})`)
    console.log(`Installed package: ${result.installedPath}`)
    console.log(`Installed version: ${result.version}`)
  }
} catch (error) {
  console.error(error?.stack ?? error)
  process.exitCode = 1
} finally {
  try {
    if (postgres.owned) {
      runCommand({
        command: 'bash',
        args: ['bin/pg.sh', 'stop'],
        cwd: repoRoot,
        environment,
        cleanup: true,
      })
    }
  } catch (error) {
    console.error(error?.stack ?? error)
    process.exitCode = 1
  }
  try {
    await rm(tempRoot, { recursive: true, force: true })
  } catch (error) {
    console.error(error?.stack ?? error)
    process.exitCode = 1
  }
}
await new Promise((resolve) => setImmediate(resolve))
process.exitCode = interruptionExitCode() ?? process.exitCode
