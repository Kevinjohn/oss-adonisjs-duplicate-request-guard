import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConsumerUsageError } from './arguments.ts'
import { repoRoot } from './settings.ts'
import { runCommandOutcome, throwIfInterrupted } from './harness.ts'

const image = 'postgres:16'
const ownerLabel = 'org.kevinjohn.request-dedup.consumer'
const invocationLabel = `${ownerLabel}.invocation`

type ManagedPostgresOptions = {
  containerName: string
  port: string
  user: string
  database: string
}

type DockerResult = {
  status: number | null
  stdout: string
  stderr: string
  error?: Error
}

async function runDocker(
  args: string[],
  timeoutMs: number,
  cleanup = false
): Promise<DockerResult> {
  return runCommandOutcome({
    command: 'docker',
    args,
    cwd: repoRoot,
    timeoutMs,
    cleanup,
    captureStderr: true,
  })
}

function requireDockerSuccess(result: DockerResult, action: string) {
  if (result.error || result.status !== 0) {
    throw new Error(`Docker ${action} failed (exit ${result.status ?? 'unavailable'})`)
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
  const result = await runDocker(
    ['container', 'ls', '-a', '--filter', `name=^/${exactName}$`, '--format', '{{.ID}}'],
    10_000
  )
  const existing = requireDockerSuccess(result, 'container preflight')
  if (existing) {
    throw new ConsumerUsageError(
      'The selected Docker container already exists. Set a unique DB_CONTAINER.'
    )
  }
}

async function ensureImage() {
  const result = await runDocker(['image', 'inspect', image], 10_000)
  if (result.status === 0) return
  if (result.error || !result.stderr.includes('No such image')) {
    requireDockerSuccess(result, 'image inspection')
  }
  requireDockerSuccess(await runDocker(['image', 'pull', image], 300_000), 'image pull')
}

async function findInvocationContainers(invocationId: string) {
  const result = await runDocker(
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
  return requireDockerSuccess(result, 'owned-container lookup')
    .split('\n')
    .map((id) => id.trim())
    .filter(Boolean)
}

async function removeContainerIds(containerIds: string[]) {
  for (const containerId of containerIds) {
    if (!/^[a-f0-9]{12,64}$/i.test(containerId)) {
      throw new Error('Docker returned an invalid owned container ID during cleanup')
    }
    requireDockerSuccess(
      await runDocker(['container', 'rm', '--force', '--volumes', containerId], 10_000, true),
      'cleanup'
    )
  }
}

async function removeOwnedContainer(containerId: string | undefined, invocationId: string) {
  const containerIds = containerId ? [containerId] : await findInvocationContainers(invocationId)
  await removeContainerIds(containerIds)
}

async function waitForPostgres(containerId: string, user: string, database: string) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    throwIfInterrupted()
    const ready = await runDocker(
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
    if (ready.status === 0) break
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  if (Date.now() >= deadline)
    throw new Error('PostgreSQL 16 did not become ready before the deadline')

  const version = requireDockerSuccess(
    await runDocker(['exec', containerId, 'postgres', '--version'], 10_000),
    'server version check'
  )
  if (!/PostgreSQL\) 16\.\d+/.test(version)) {
    throw new Error('Managed server is not PostgreSQL 16')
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
    const createdId = requireDockerSuccess(
      await runDocker(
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
      ),
      'container creation'
    )
    if (!/^[a-f0-9]{12,64}$/i.test(createdId)) {
      throw new Error('Docker did not return a valid PostgreSQL container ID')
    }
    containerId = createdId
    await checkInterruptionBeforeContainerStart()
    requireDockerSuccess(
      await runDocker(['container', 'start', containerId], 30_000),
      'container start'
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
    await rm(environmentDirectory, { recursive: true, force: true })
  } catch (error) {
    failure = combineFailures(failure, error)
  }
  if (failure) throw failure
  return result
}
