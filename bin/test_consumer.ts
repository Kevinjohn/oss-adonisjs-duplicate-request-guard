#!/usr/bin/env node

import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { ConsumerUsageError, parseConsumerArguments } from './helpers/consumer/arguments.ts'
import { runConsumerApp } from './helpers/consumer/consumer_app.ts'
import {
  installConsumerSignals,
  interruptionExitCode,
  runCommand,
} from './helpers/consumer/harness.ts'
import { withManagedPostgres } from './helpers/consumer/managed_postgres.ts'
import {
  externalPostgres,
  makeManagedPostgresOptions,
  repoRoot,
  selectDatabases,
  tempRoot,
} from './helpers/consumer/settings.ts'

async function packCandidate() {
  await runCommand({ command: 'pnpm', args: ['build'], cwd: repoRoot })
  const destination = join(tempRoot, 'package')
  await mkdir(destination)
  await runCommand({
    command: 'pnpm',
    args: ['pack', '--pack-destination', destination],
    cwd: repoRoot,
  })
  const entries = await readdir(destination)
  const archives = entries.filter((name) => name.endsWith('.tgz'))
  if (archives.length !== 1)
    throw new Error(`Expected one package archive; found ${archives.length}`)
  return join(destination, archives[0])
}

let phase = 'candidate package build'
installConsumerSignals()
let profiles: ReturnType<typeof parseConsumerArguments>['profiles'] = []
let databases: ReturnType<typeof parseConsumerArguments>['databases'] = []
try {
  const selected = parseConsumerArguments(process.argv.slice(2))
  profiles = selected.profiles
  databases = selected.databases
  selectDatabases(databases)
  await mkdir(tempRoot)
  const archive = await packCandidate()
  const runProfiles = async (environment?: NodeJS.ProcessEnv) => {
    for (const profile of profiles) {
      phase = `${profile} installed consumer`
      const result = await runConsumerApp(
        archive,
        profile,
        environment,
        !externalPostgres ? environment?.DB_PASSWORD : undefined
      )
      console.log(`Installed-consumer gate passed (${profile}: ${databases.join(', ')})`)
      console.log(`Installed version: ${result.version}`)
    }
  }
  if (!databases.includes('pg')) await runProfiles()
  else if (externalPostgres) await runProfiles(process.env)
  else {
    phase = 'managed PostgreSQL startup'
    // The supervisor's pg.Client also reads PG* defaults from this CLI process.
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('PG')) delete process.env[name]
    }
    await withManagedPostgres(makeManagedPostgresOptions(), runProfiles)
  }
} catch (error) {
  const reason = error instanceof ConsumerUsageError ? `: ${error.message}` : ''
  console.error(`Installed-consumer gate failed during ${phase}${reason}`)
  process.exitCode = 1
} finally {
  try {
    await rm(tempRoot, { recursive: true, force: true })
  } catch (error) {
    console.error('Installed-consumer temporary directory cleanup failed')
    process.exitCode = 1
  }
}
await new Promise((resolve) => setImmediate(resolve))
process.exitCode = interruptionExitCode() ?? process.exitCode
