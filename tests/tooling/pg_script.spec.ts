import { spawn, type ChildProcess } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
  createStarted: string
  releaseCreate: string
  dockerLog: string
  testStarted: string
  testTerminated: string
  env: NodeJS.ProcessEnv
  child?: ChildProcess
}

async function makeFixture(
  registerCleanup: (callback: () => Promise<void>) => void,
  options: { waitForCreate?: boolean; failCreate?: boolean; testSignalsParent?: boolean } = {}
): Promise<Fixture> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'request-dedup-pg-script-'))
  const bin = path.join(directory, 'bin')
  await mkdir(bin)
  const fixture: Fixture = {
    directory,
    created: path.join(directory, 'created-container'),
    createStarted: path.join(directory, 'create-started'),
    releaseCreate: path.join(directory, 'release-create'),
    dockerLog: path.join(directory, 'docker.log'),
    testStarted: path.join(directory, 'test-started'),
    testTerminated: path.join(directory, 'test-terminated'),
    env: {},
  }
  registerCleanup(async () => {
    await writeFile(fixture.releaseCreate, '')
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
    'if [[ "$1 $2" == "container create" ]]; then',
    '  while (($#)); do',
    '    if [[ "$1" == --label && "$2" == "$MOCK_INVOCATION_LABEL="* ]]; then',
    '      printf \'%s\\n\' "${2##*=}" > "$MOCK_INVOCATION_VALUE"',
    '    fi',
    '    shift',
    '  done',
    '  touch "$MOCK_CREATE_STARTED"',
    '  if [[ "${MOCK_WAIT_FOR_CREATE:-0}" == 1 ]]; then',
    "    trap '' HUP INT TERM",
    '    until [[ -e "$MOCK_RELEASE_CREATE" ]]; do sleep 0.02; done',
    '  fi',
    '  printf \'%s\\n\' fixture-container > "$MOCK_CREATED"',
    '  if [[ "${MOCK_FAIL_CREATE:-0}" == 1 ]]; then exit 23; fi',
    "  printf '%s\\n' fixture-container",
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
    '    cat "$MOCK_CREATED"',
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
    MOCK_DOCKER_LOG: fixture.dockerLog,
    MOCK_CREATED: fixture.created,
    MOCK_CREATE_STARTED: fixture.createStarted,
    MOCK_RELEASE_CREATE: fixture.releaseCreate,
    MOCK_INVOCATION_LABEL: 'org.kevinjohn.request-dedup.invocation',
    MOCK_INVOCATION_VALUE: path.join(directory, 'invocation-value'),
    MOCK_TEST_STARTED: fixture.testStarted,
    MOCK_TEST_TERMINATED: fixture.testTerminated,
    MOCK_WAIT_FOR_CREATE: options.waitForCreate ? '1' : '0',
    MOCK_FAIL_CREATE: options.failCreate ? '1' : '0',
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
  const fixture = await makeFixture(cleanup, { failCreate: true })
  const child = launch(fixture)
  const result = await collectExit(child, await captureChildOutput(child))
  const dockerLog = await readFile(fixture.dockerLog, 'utf8')
  assert.equal(result.code, 23, result.text)
  assert.match(dockerLog, /container ls -aq .*label=org\.kevinjohn\.request-dedup\.invocation=/)
  assert.match(dockerLog, /container rm -fv fixture-container/)
  await assert.rejects(() => readFile(fixture.created), /ENOENT/)
})

test('cleans up an interrupted Docker create by its invocation label', async ({
  cleanup,
  assert,
}) => {
  const fixture = await makeFixture(cleanup, { waitForCreate: true, failCreate: true })
  const child = launch(fixture)
  const output = await captureChildOutput(child)
  await waitForFile(fixture.createStarted)
  process.kill(-child.pid!, 'SIGTERM')
  await writeFile(fixture.releaseCreate, '')
  const result = await collectExit(child, output)
  const dockerLog = await readFile(fixture.dockerLog, 'utf8')
  assert.equal(result.code, 143, result.text)
  assert.match(dockerLog, /container ls -aq .*label=org\.kevinjohn\.request-dedup\.invocation=/)
  assert.match(dockerLog, /container rm -fv fixture-container/)
  await assert.rejects(() => readFile(fixture.created), /ENOENT/)
})

test('keeps a successfully started manual PostgreSQL container', async ({ cleanup, assert }) => {
  const fixture = await makeFixture(cleanup)
  const child = launch(fixture, 'start')
  const result = await collectExit(child, await captureChildOutput(child))
  const dockerLog = await readFile(fixture.dockerLog, 'utf8')
  assert.equal(result.code, 0, result.text)
  assert.match(dockerLog, /container create .*--label org\.kevinjohn\.request-dedup\.invocation=/)
  assert.notInclude(dockerLog, 'container rm -fv')
  assert.equal(await readFile(fixture.created, 'utf8'), 'fixture-container\n')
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
  assert.match(dockerLog, /container rm -fv fixture-container/)
  await assert.rejects(() => readFile(fixture.created), /ENOENT/)
})
