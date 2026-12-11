import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConsumerUsageError } from './arguments.ts'
import { repoRoot } from './settings.ts'
import { ConsumerCommandError, runCommandOutcome, throwIfInterrupted } from './harness.ts'
import { type ConsumerCheck, ConsumerCheckError, runConsumerCheck } from './diagnostics.ts'

const image = 'postgres:16'
const ownerLabel = 'org.kevinjohn.request-dedup.consumer'
const invocationLabel = `${ownerLabel}.invocation`

type ManagedPostgresOptions = {
  containerName: string
  port: string
  user: string
  database: string
}

async function runDocker(
  action: ConsumerCheck,
  args: string[],
  timeoutMs: number,
  cleanup = false
) {
  return runConsumerCheck(
    action,
    () =>
      runCommandOutcome({
        command: 'docker',
        args,
        cwd: repoRoot,
        timeoutMs,
        cleanup,
        captureStderr: true,
      }),
    'pg'
  )
}

function requireDockerSuccess(
  result: Awaited<ReturnType<typeof runDocker>>,
  action: ConsumerCheck
) {
  if (result.error || result.status !== 0) {
    throw new ConsumerCheckError(action, 'pg', new ConsumerCommandError(result))
  }
  return result.stdout.trim()
}

function validateOptions({ containerName, port }: ManagedPostgresOptions) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(containerName)) {
    throw new ConsumerUsageError('DB_CONTAINER must be a valid Docker container name')
  }
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) {
    throw new ConsumerUsageError('DB_PORT must be an integer from 1 to 65535')
  }
}

async function assertContainerNameAvailable(containerName: string) {
  const exactName = containerName.replaceAll('.', '[.]')
  const action = 'check Docker container name'
  const result = await runDocker(
    action,
    ['container', 'ls', '-a', '--filter', `name=^/${exactName}$`, '--format', '{{.ID}}'],
    10_000
  )
  const existing = requireDockerSuccess(result, action)
  if (existing) {
    throw new ConsumerUsageError(
      'The selected Docker container already exists. Set a unique DB_CONTAINER.'
    )
  }
}

async function ensureImage() {
  const action = 'inspect PostgreSQL Docker image'
  const result = await runDocker(action, ['image', 'inspect', image], 10_000)
  if (result.status === 0) return
  if (result.error || !result.stderr.includes('No such image')) {
    requireDockerSuccess(result, action)
  }
  await runDockerChecked('pull PostgreSQL Docker image', ['image', 'pull', image], 300_000)
}

async function runDockerChecked(
  action: ConsumerCheck,
  args: string[],
  timeoutMs: number,
  cleanup = false
) {
  return requireDockerSuccess(await runDocker(action, args, timeoutMs, cleanup), action)
}

async function findInvocationContainers(invocationId: string) {
  const ids = await runDockerChecked(
    'find owned PostgreSQL container',
    [
      'container',
      'ls',
      '-a',
      '-q',
      '--filter',
      `label=${ownerLabel}`,
      '--filter',
      `label=${invocationLabel}=${invocationId}`,
    ],
    10_000,
    true
  )
  return ids
    .split('\n')
    .map((id) => id.trim())
    .filter(Boolean)
}

async function removeContainerIds(containerIds: string[]) {
  for (const containerId of containerIds) {
    if (!/^[a-f0-9]{12,64}$/i.test(containerId)) {
      throw new ConsumerCheckError('verify owned PostgreSQL container ID during cleanup', 'pg')
    }
    await runDockerChecked(
      'remove owned PostgreSQL container',
      ['container', 'rm', '--force', '--volumes', containerId],
      10_000,
      true
    )
  }
}

async function removeOwnedContainer(containerId: string | undefined, invocationId: string) {
  const containerIds = containerId ? [containerId] : await findInvocationContainers(invocationId)
  await removeContainerIds(containerIds)
}

async function waitForPostgres(containerId: string, user: string, database: string) {
  const deadline = Date.now() + 30_000
  let probe: Awaited<ReturnType<typeof runDocker>> | undefined
  while (Date.now() < deadline) {
    throwIfInterrupted()
    probe = await runDocker(
      'probe PostgreSQL readiness',
      [
        'exec',
        containerId,
        'pg_isready',
        '-q',
        '-h',
        '127.0.0.1',
        '-t',
        '1',
        '-U',
        user,
        '-d',
        database,
      ],
      5_000
    )
    if (probe.status === 0) break
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  if (Date.now() >= deadline) {
    throw new ConsumerCheckError(
      'PostgreSQL 16 readiness deadline expired',
      'pg',
      probe && new ConsumerCommandError(probe)
    )
  }

  const action = 'check managed PostgreSQL server version'
  const version = await runDockerChecked(
    action,
    ['exec', containerId, 'postgres', '--version'],
    10_000
  )
  if (!/PostgreSQL\) 16\.\d+/.test(version)) {
    throw new ConsumerCheckError(action, 'pg')
  }
}

function combineFailures(previous: unknown, next: unknown) {
  return previous
    ? new AggregateError([previous, next], 'Managed PostgreSQL run and cleanup both failed')
    : next
}

/** Yield once so a pending signal is handled before starting the owned container. */
export async function checkInterruptionBeforeContainerStart() {
  await new Promise<void>((resolve) => setImmediate(resolve))
  throwIfInterrupted()
}

/** Runs an action with a PostgreSQL 16 container owned by this invocation. */
export async function withManagedPostgres<T>(
  options: ManagedPostgresOptions,
  action: (environment: NodeJS.ProcessEnv) => Promise<T>
): Promise<T> {
  validateOptions(options)
  await assertContainerNameAvailable(options.containerName)
  await ensureImage()
  throwIfInterrupted()

  const invocationId = randomUUID()
  const password = randomBytes(32).toString('base64url')
  const environmentDirectory = await mkdtemp(join(tmpdir(), 'request-dedup-pg-env-'))
  const environmentFile = join(environmentDirectory, 'postgres.env')

  let containerId: string | undefined
  let result!: T
  let failure: unknown
  try {
    await writeFile(
      environmentFile,
      `POSTGRES_USER=${options.user}\nPOSTGRES_PASSWORD=${password}\nPOSTGRES_DB=${options.database}\n`,
      { mode: 0o600 }
    )
    const createdId = await runDockerChecked(
      'create PostgreSQL container',
      [
        'container',
        'create',
        '--pull=never',
        '--name',
        options.containerName,
        '--label',
        `${ownerLabel}=true`,
        '--label',
        `${invocationLabel}=${invocationId}`,
        '--publish',
        `127.0.0.1:${options.port}:5432`,
        '--env-file',
        environmentFile,
        image,
      ],
      30_000
    )
    if (!/^[a-f0-9]{12,64}$/i.test(createdId)) {
      throw new ConsumerCheckError('verify newly created PostgreSQL container ID', 'pg')
    }
    containerId = createdId
    await checkInterruptionBeforeContainerStart()
    await runDockerChecked(
      'start PostgreSQL container',
      ['container', 'start', containerId],
      30_000
    )
    await waitForPostgres(containerId, options.user, options.database)
    console.log(`Managed PostgreSQL 16 is ready on loopback port ${options.port}`)
    result = await action({
      ...process.env,
      DB_CLIENT: 'pg',
      DB_HOST: '127.0.0.1',
      DB_PORT: options.port,
      DB_USER: options.user,
      DB_PASSWORD: password,
      DB_DATABASE: options.database,
    })
  } catch (error) {
    failure = error
  }

  try {
    await removeOwnedContainer(containerId, invocationId)
  } catch (error) {
    failure = combineFailures(failure, error)
  }
  try {
    await runConsumerCheck(
      'remove PostgreSQL credential directory',
      () => rm(environmentDirectory, { recursive: true, force: true }),
      'pg'
    )
  } catch (error) {
    failure = combineFailures(failure, error)
  }
  if (failure) throw failure
  return result
}
