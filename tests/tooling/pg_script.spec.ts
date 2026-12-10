import { spawn, type ChildProcess } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@japa/runner'
import { captureChildOutput, collectExit, waitForFile } from './child_process.ts'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const runnerPath = path.join(repoRoot, 'bin/pg.sh')

type Fixture = {
  directory: string
  created: string
  pullStarted: string
  createStarted: string
  dockerTerminated: string
  dockerLog: string
  testStarted: string
  testTerminated: string
  env: NodeJS.ProcessEnv
  child?: ChildProcess
}

async function makeFixture(
  registerCleanup: (callback: () => Promise<void>) => void,
  options: {
    failure?: 'missing-id' | 'blocked-pull' | 'blocked-create'
    testSignalsParent?: boolean
  } = {}
): Promise<Fixture> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'request-dedup-pg-script-'))
  const bin = path.join(directory, 'bin')
  await mkdir(bin)
  const fixture: Fixture = {
    directory,
    created: path.join(directory, 'created-container'),
    pullStarted: path.join(directory, 'pull-started'),
    createStarted: path.join(directory, 'create-started'),
    dockerTerminated: path.join(directory, 'docker-terminated'),
    dockerLog: path.join(directory, 'docker.log'),
    testStarted: path.join(directory, 'test-started'),
    testTerminated: path.join(directory, 'test-terminated'),
    env: {},
  }
  registerCleanup(async () => {
    const child = fixture.child
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
      await closed
    }
    child?.stdout?.destroy()
    child?.stderr?.destroy()
    await rm(directory, { recursive: true, force: true })
  })

  const dockerScript = [
    '#!/usr/bin/env bash',
    'set -eu',
    'printf \'%s\\n\' "$*" >> "$MOCK_DOCKER_LOG"',
    'if [[ "$1 $2" == "image inspect" ]]; then',
    '  [[ "${MOCK_FAILURE:-}" != blocked-pull ]]',
    '  exit',
    'fi',
    'if [[ "$1 $2" == "image pull" ]]; then',
    '  touch "$MOCK_PULL_STARTED"',
    '  trap \'touch "$MOCK_DOCKER_TERMINATED"; exit 0\' TERM',
    '  while :; do sleep 0.02; done',
    'fi',
    'if [[ "$1 $2" == "container create" ]]; then',
    '  [[ " $* " == *" --pull=never "* ]] || exit 42',
    '  while (($#)); do',
    '    if [[ "$1" == --label && "$2" == "$MOCK_INVOCATION_LABEL="* ]]; then',
    '      printf \'%s\\n\' "${2##*=}" > "$MOCK_INVOCATION_VALUE"',
    '    fi',
    '    shift',
    '  done',
    '  touch "$MOCK_CREATED"',
    '  touch "$MOCK_CREATE_STARTED"',
    '  if [[ "${MOCK_FAILURE:-}" == blocked-create ]]; then',
    '    trap \'touch "$MOCK_DOCKER_TERMINATED"; exit 0\' TERM',
    '    while :; do sleep 0.02; done',
    '  fi',
    '  if [[ "${MOCK_FAILURE:-}" == missing-id ]]; then exit 23; fi',
    "  printf '%s\\n' 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    '  exit 0',
    'fi',
    'if [[ "$1 $2" == "container start" ]]; then exit 0; fi',
    'if [[ "$1" == exec && "$*" == *pg_isready* ]]; then exit 0; fi',
    'if [[ "$1" == exec && "$*" == *postgres* ]]; then echo version; exit 0; fi',
    'if [[ "$1 $2 $3" == "container ls -aq" ]]; then',
    '  while (($#)); do',
    '    if [[ "$1" == --filter && "$2" == label="$MOCK_INVOCATION_LABEL="* ]]; then',
    '      expected="${2##*=}"',
    '      break',
    '    fi',
    '    shift',
    '  done',
    '  if [[ -f "$MOCK_CREATED" && -f "$MOCK_INVOCATION_VALUE" &&',
    '        "$expected" == "$(cat "$MOCK_INVOCATION_VALUE")" ]]; then',
    '    printf "%s\\n" fixture-container',
    '  fi',
    '  exit 0',
    'fi',
    'if [[ "$1 $2 $3" == "container rm -fv" ]]; then rm -f "$MOCK_CREATED"; exit 0; fi',
    'exit 0',
  ].join('\n')
  await writeFile(path.join(bin, 'docker'), dockerScript, { mode: 0o755 })
  await chmod(path.join(bin, 'docker'), 0o755)
  const pnpmScript = [
    '#!/usr/bin/env bash',
    'set -eu',
    'touch "$MOCK_TEST_STARTED"',
    'if [[ "${MOCK_TEST_SIGNALS_PARENT:-0}" == 1 ]]; then',
    '  trap \'touch "$MOCK_TEST_TERMINATED"; exit 0\' TERM',
    '  kill -TERM "$PPID"',
    '  while :; do sleep 0.02; done',
    'fi',
  ].join('\n')
  await writeFile(path.join(bin, 'pnpm'), pnpmScript, { mode: 0o755 })
  await chmod(path.join(bin, 'pnpm'), 0o755)
  await writeFile(fixture.dockerLog, '')
  fixture.env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    DB_CONTAINER: 'request-dedup-pg-script-fixture',
    DB_PORT: '55433',
    TMPDIR: directory,
    MOCK_DOCKER_LOG: fixture.dockerLog,
    MOCK_CREATED: fixture.created,
    MOCK_PULL_STARTED: fixture.pullStarted,
    MOCK_CREATE_STARTED: fixture.createStarted,
    MOCK_DOCKER_TERMINATED: fixture.dockerTerminated,
    MOCK_INVOCATION_LABEL: 'org.kevinjohn.request-dedup.invocation',
    MOCK_INVOCATION_VALUE: path.join(directory, 'invocation-value'),
    MOCK_TEST_STARTED: fixture.testStarted,
    MOCK_TEST_TERMINATED: fixture.testTerminated,
    MOCK_FAILURE: options.failure ?? '',
    MOCK_TEST_SIGNALS_PARENT: options.testSignalsParent ? '1' : '0',
  }
  return fixture
}

function launch(fixture: Fixture, mode: 'start' | 'test' = 'test'): ChildProcess {
  const child = spawn('bash', [runnerPath, mode], {
    cwd: repoRoot,
    detached: true,
    env: fixture.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  fixture.child = child
  return child
}

test('removes a container created before Docker returned its ID', async ({ cleanup, assert }) => {
  const fixture = await makeFixture(cleanup, { failure: 'missing-id' })
  const child = launch(fixture)
  const result = await collectExit(child, await captureChildOutput(child))
  const dockerLog = await readFile(fixture.dockerLog, 'utf8')
  assert.equal(result.code, 23, result.text)
  assert.match(dockerLog, /container ls -aq .*label=org\.kevinjohn\.request-dedup\.invocation=/)
  assert.match(dockerLog, /container rm -fv fixture-container/)
  assert.isFalse(existsSync(fixture.created))
})

for (const phase of ['blocked-pull', 'blocked-create'] as const) {
  test(`cancels a blocked Docker ${phase} and cleans its invocation`, async ({
    cleanup,
    assert,
  }) => {
    const fixture = await makeFixture(cleanup, { failure: phase })
    const child = launch(fixture)
    const output = await captureChildOutput(child)
    const exited = collectExit(child, output)
    await waitForFile(phase === 'blocked-pull' ? fixture.pullStarted : fixture.createStarted)
    process.kill(-child.pid!, 'SIGTERM')

    const result = await Promise.race([
      exited,
      new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 2500)),
    ])
    assert.notEqual(result, 'pending', 'signal cleanup must not wait for Docker')
    if (result === 'pending') throw new Error('Timed out waiting for signal cleanup')
    assert.equal(result.code, 143, result.text)
    await waitForFile(fixture.dockerTerminated)
    assert.isFalse(existsSync(fixture.created))
    assert.isFalse(
      readdirSync(fixture.directory).some((name) => name.startsWith('request-dedup-pg-create.'))
    )

    const dockerLog = await readFile(fixture.dockerLog, 'utf8')
    if (phase === 'blocked-pull') {
      assert.include(dockerLog, 'image pull postgres:16')
      assert.notMatch(dockerLog, /^container create /m)
    } else {
      assert.match(dockerLog, /^container create --pull=never /m)
      assert.match(dockerLog, /container ls -aq .*label=org\.kevinjohn\.request-dedup\.invocation=/)
      assert.include(dockerLog, 'container rm -fv fixture-container')
    }
  }).timeout(10_000)
}

test('bounds local Docker create and removes a partial container', async ({ cleanup, assert }) => {
  const fixture = await makeFixture(cleanup, { failure: 'blocked-create' })
  const child = launch(fixture)
  const result = await collectExit(child, await captureChildOutput(child))
  const dockerLog = await readFile(fixture.dockerLog, 'utf8')
  assert.equal(result.code, 1, result.text)
  assert.include(result.text, 'within 30 seconds')
  await waitForFile(fixture.dockerTerminated)
  assert.match(dockerLog, /^container create --pull=never /m)
  assert.match(dockerLog, /container ls -aq .*label=org\.kevinjohn\.request-dedup\.invocation=/)
  assert.include(dockerLog, 'container rm -fv fixture-container')
  assert.isFalse(existsSync(fixture.created))
  assert.isFalse(
    readdirSync(fixture.directory).some((name) => name.startsWith('request-dedup-pg-create.'))
  )
}).timeout(40_000)

test('keeps a successfully started manual PostgreSQL container', async ({ cleanup, assert }) => {
  const fixture = await makeFixture(cleanup)
  const child = launch(fixture, 'start')
  const result = await collectExit(child, await captureChildOutput(child))
  const dockerLog = await readFile(fixture.dockerLog, 'utf8')
  assert.equal(result.code, 0, result.text)
  assert.match(
    dockerLog,
    /container create --pull=never .*--label org\.kevinjohn\.request-dedup\.invocation=/
  )
  assert.notInclude(dockerLog, 'container rm -fv')
  assert.isTrue(existsSync(fixture.created))
})

test('registers the test process before handling an immediate signal', async ({
  cleanup,
  assert,
}) => {
  const fixture = await makeFixture(cleanup, { testSignalsParent: true })
  const child = launch(fixture)
  const result = await collectExit(child, await captureChildOutput(child))
  const dockerLog = await readFile(fixture.dockerLog, 'utf8')
  assert.equal(result.code, 143, result.text)
  await waitForFile(fixture.testTerminated)
  assert.match(dockerLog, /container rm -fv [0-9a-f]{12,64}/)
  assert.isFalse(existsSync(fixture.created))
})
