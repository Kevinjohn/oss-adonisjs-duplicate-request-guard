#!/usr/bin/env node

import { mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import {
  suppliedCandidateArchive,
  writeConsumerEvidence,
  type CandidateArchive,
} from './helpers/consumer_archive.ts'
import { parseConsumerArguments } from './helpers/consumer/arguments.ts'
import { runConsumerApp } from './helpers/consumer/consumer_app.ts'
import {
  type ConsumerPhase,
  reportConsumerFailure,
  runConsumerCheck,
} from './helpers/consumer/diagnostics.ts'
import {
  installConsumerSignals,
  interruptionExitCode,
  runCommand,
} from './helpers/consumer/harness.ts'
import { withManagedPostgres } from './helpers/consumer/managed_postgres.ts'
import { ConsumerProfileError } from './helpers/consumer/profile_error.ts'
import {
  externalPostgres,
  makeManagedPostgresOptions,
  repoRoot,
  selectDatabases,
  tempRoot,
} from './helpers/consumer/settings.ts'

async function packCandidate(): Promise<CandidateArchive> {
  const sourceManifest = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8')) as {
    name: string
    version: string
  }
  const supplied = await suppliedCandidateArchive(sourceManifest.name, sourceManifest.version)
  if (supplied) return supplied
  await runConsumerCheck('build candidate package', () =>
    runCommand({ command: 'pnpm', args: ['build'], cwd: repoRoot })
  )
  const destination = join(tempRoot, 'package')
  return runConsumerCheck('pack candidate archive', async () => {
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
    const path = join(destination, archives[0])
    return {
      path,
      sha256: createHash('sha256')
        .update(await readFile(path))
        .digest('hex'),
      name: sourceManifest.name,
      version: sourceManifest.version,
    }
  })
}

let phase: ConsumerPhase = 'candidate package build'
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
      try {
        const result = await runConsumerApp(
          archive,
          profile,
          environment,
          !externalPostgres ? environment?.DB_PASSWORD : undefined
        )
        console.log(`Installed-consumer gate passed (${profile}: ${databases.join(', ')})`)
        console.log(`Installed version: ${result.version}`)
        await writeConsumerEvidence(archive, profile, databases[0] ?? '')
      } catch (error) {
        throw new ConsumerProfileError(profile, error)
      }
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
    await withManagedPostgres(makeManagedPostgresOptions(), async (environment) => {
      await runProfiles(environment)
      phase = 'managed PostgreSQL cleanup'
    })
  }
} catch (error) {
  reportConsumerFailure(
    phase,
    error,
    phase === 'candidate package build' && profiles.length === 1 ? profiles[0] : undefined,
    databases.length === 1 ? databases[0] : undefined
  )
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
