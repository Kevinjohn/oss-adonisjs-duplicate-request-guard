import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { repoRoot } from './helpers/consumer/settings.ts'

const faultPreload = new URL('../tests/tooling/sqlite_migration_fault_preload.mjs', import.meta.url)
  .href
const password = 'synthetic-diagnostic-password'
const connectionString = 'postgresql://fixture:synthetic-password@localhost/fixture'
const token = 'synthetic-diagnostic-token'

function runConsumerGate(environment: NodeJS.ProcessEnv) {
  return new Promise<{ code: number | string | null; stdout: string; stderr: string }>(
    (resolve) => {
      execFile(
        'pnpm',
        ['test:consumer', '--profile=floor', '--database=sqlite'],
        { cwd: repoRoot, env: environment, timeout: 15 * 60 * 1000 },
        (error, stdout, stderr) =>
          resolve({ code: error ? (error.code ?? null) : 0, stdout, stderr })
      )
    }
  )
}

const temporaryDirectory = await mkdtemp(join(tmpdir(), 'dedup-installed-failure-'))
const faultMarker = join(temporaryDirectory, 'fault-injected')
const nodeOptions = [process.env.NODE_OPTIONS, `--import=${faultPreload}`].filter(Boolean).join(' ')

try {
  const result = await runConsumerGate({
    ...process.env,
    TMPDIR: temporaryDirectory,
    NODE_OPTIONS: nodeOptions,
    FAULT_DIAGNOSTIC_PASSWORD: password,
    DATABASE_URL: connectionString,
    CI_TEST_TOKEN: token,
    FAULT_MARKER_PATH: faultMarker,
  })

  if (result.code !== 1) throw new Error('Installed-consumer gate did not exit with status 1.')
  for (const canary of [
    password,
    connectionString,
    token,
    'INSTALLED_FIXTURE_STDOUT_CANARY',
    'INSTALLED_FIXTURE_STDERR_CANARY',
    'injected installed SQLite migration fault',
  ]) {
    if (`${result.stdout}${result.stderr}`.includes(canary)) {
      throw new Error('Installed-consumer gate leaked fixture output.')
    }
  }
  const expectedDiagnostic =
    'Installed-consumer gate failed during floor installed consumer: run published migration (profile=floor, database=sqlite); exit 22'
  const stderrLines = stripVTControlCharacters(result.stderr).trim().split(/\r?\n/).filter(Boolean)
  const gateDiagnostics = stderrLines.filter((line) =>
    line.startsWith('Installed-consumer gate failed during ')
  )
  if (gateDiagnostics.length !== 1 || gateDiagnostics[0] !== expectedDiagnostic) {
    throw new Error('Installed-consumer gate did not report the reserved SQLite migration failure.')
  }
  if ((await readFile(faultMarker, 'utf8')) !== 'sqlite-migration-fault-preload-v1') {
    throw new Error('Installed SQLite fault injection did not reach the migration query.')
  }
  await unlink(faultMarker)
  const remainingFiles = await readdir(temporaryDirectory)
  if (remainingFiles.some((name) => name.startsWith('request-dedup-consumer-'))) {
    throw new Error('Installed-consumer gate left its temporary consumer directory behind.')
  }
  console.log('Installed-consumer SQLite failure protocol passed.')
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true })
}
