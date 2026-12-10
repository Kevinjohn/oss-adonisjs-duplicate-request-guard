import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@japa/runner'
import {
  captureChildOutput,
  collectExit,
  isGone,
  waitForFile,
  waitForPid,
} from './child_process.ts'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const runnerPath = path.join(repoRoot, 'bin/pg.sh')

type Fixture = {
  directory: string
  created: string
  dockerPid: string
  dockerTerminated: string
  dockerLog: string
  testStarted: string
  testTerminated: string
  testPid: string
  env: NodeJS.ProcessEnv
  child?: ChildProcess
}

async function makeFixture(
  registerCleanup: (callback: () => Promise<void>) => void,
  options: {
    failure?:
      | 'missing-id'
      | 'blocked-pull'
      | 'blocked-create'
      | 'blocked-inspect'
      | 'blocked-start'
      | 'blocked-readiness'
      | 'blocked-version'
    testSignalsParent?: boolean
    stubbornTest?: boolean
  } = {}
): Promise<Fixture> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'request-dedup-pg-script-'))
  const bin = path.join(directory, 'bin')
  await mkdir(bin)
  const fixture: Fixture = {
    directory,
    created: path.join(directory, 'created-container'),
    dockerPid: path.join(directory, 'docker-pid'),
    dockerTerminated: path.join(directory, 'docker-terminated'),
    dockerLog: path.join(directory, 'docker.log'),
    testStarted: path.join(directory, 'test-started'),
    testTerminated: path.join(directory, 'test-terminated'),
    testPid: path.join(directory, 'test-pid'),
    env: {},
  }
  registerCleanup(async () => {
    for (const record of [fixture.dockerPid, fixture.testPid]) {
      const pid = Number(await readFile(record, 'utf8').catch(() => ''))
      if (pid > 0) {
        try {
          process.kill(-pid, 'SIGKILL')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        }
      }
    }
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
    'block_docker() {',
    '  trap \'touch "$MOCK_DOCKER_TERMINATED"; exit 0\' TERM',
    '  printf "%s" "$$" > "$MOCK_DOCKER_PID.tmp"',
    '  mv "$MOCK_DOCKER_PID.tmp" "$MOCK_DOCKER_PID"',
    '  while kill -0 "$MOCK_FIXTURE_OWNER" 2>/dev/null; do sleep 0.02; done',
    '  exit 1',
    '}',
    'if [[ "$1 $2" == "image inspect" ]]; then',
    '  if [[ "${MOCK_FAILURE:-}" == blocked-inspect ]]; then block_docker; fi',
    '  [[ "${MOCK_FAILURE:-}" != blocked-pull ]]',
    '  exit',
    'fi',
    'if [[ "$1 $2" == "image pull" ]]; then',
    '  block_docker',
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
    '  if [[ "${MOCK_FAILURE:-}" == blocked-create ]]; then block_docker; fi',
    '  if [[ "${MOCK_FAILURE:-}" == missing-id ]]; then exit 23; fi',
    "  printf '%s\\n' 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    '  exit 0',
    'fi',
    'if [[ "$1 $2" == "container start" ]]; then',
    '  if [[ "${MOCK_FAILURE:-}" == blocked-start ]]; then block_docker; fi',
    '  exit 0',
    'fi',
    'if [[ "$1" == exec && "$*" == *pg_isready* ]]; then',
    '  if [[ "${MOCK_FAILURE:-}" == blocked-readiness ]]; then block_docker; fi',
    '  exit 0',
    'fi',
    'if [[ "$1" == exec && "$*" == *postgres* ]]; then',
    '  if [[ "${MOCK_FAILURE:-}" == blocked-version ]]; then block_docker; fi',
    '  echo version; exit 0',
    'fi',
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
    'if [[ "$1" != test && "$1" != quick:test ]]; then exit 0; fi',
    'if [[ "${MOCK_STUBBORN_TEST:-0}" == 1 ]]; then',
    '  trap \'touch "$MOCK_TEST_TERMINATED"\' TERM',
    '  printf "%s" "$$" > "$MOCK_TEST_PID.tmp"',
    '  mv "$MOCK_TEST_PID.tmp" "$MOCK_TEST_PID"',
    '  while kill -0 "$MOCK_FIXTURE_OWNER" 2>/dev/null; do sleep 0.02 || true; done',
    'fi',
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
    MOCK_DOCKER_PID: fixture.dockerPid,
    MOCK_FIXTURE_OWNER: String(process.pid),
    MOCK_DOCKER_TERMINATED: fixture.dockerTerminated,
    MOCK_INVOCATION_LABEL: 'org.kevinjohn.request-dedup.invocation',
    MOCK_INVOCATION_VALUE: path.join(directory, 'invocation-value'),
    MOCK_TEST_STARTED: fixture.testStarted,
    MOCK_TEST_TERMINATED: fixture.testTerminated,
    MOCK_TEST_PID: fixture.testPid,
    MOCK_STUBBORN_TEST: options.stubbornTest ? '1' : '0',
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

for (const phase of [
  'blocked-inspect',
  'blocked-pull',
  'blocked-create',
  'blocked-start',
  'blocked-readiness',
  'blocked-version',
] as const) {
  test(`cancels a blocked Docker ${phase} and cleans its invocation`, async ({
    cleanup,
    assert,
  }) => {
    const fixture = await makeFixture(cleanup, { failure: phase })
    const child = launch(fixture)
    const output = await captureChildOutput(child)
    const exited = collectExit(child, output)
    const dockerPid = await waitForPid(fixture.dockerPid)
    process.kill(-child.pid!, 'SIGTERM')

    const result = await Promise.race([
      exited,
      new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 2500)),
    ])
    assert.notEqual(result, 'pending', 'signal cleanup must not wait for Docker')
    if (result === 'pending') throw new Error('Timed out waiting for signal cleanup')
    assert.equal(result.code, 143, result.text)
    await waitForFile(fixture.dockerTerminated)
    assert.isTrue(await isGone(dockerPid))
    assert.isFalse(existsSync(fixture.created))
    assert.isFalse(
      readdirSync(fixture.directory).some((name) => name.startsWith('request-dedup-pg-create.'))
    )

    const dockerLog = await readFile(fixture.dockerLog, 'utf8')
    if (phase === 'blocked-pull') {
      assert.include(dockerLog, 'image pull postgres:16')
      assert.notMatch(dockerLog, /^container create /m)
    } else if (phase === 'blocked-create') {
      assert.match(dockerLog, /^container create --pull=never /m)
      assert.match(dockerLog, /container ls -aq .*label=org\.kevinjohn\.request-dedup\.invocation=/)
      assert.include(dockerLog, 'container rm -fv fixture-container')
    } else if (phase !== 'blocked-inspect') {
      assert.match(dockerLog, /container rm -fv [0-9a-f]{12,64}/)
    }
  }).timeout(10_000)
}

test('bounds local Docker create and removes a partial container', async ({ cleanup, assert }) => {
  const fixture = await makeFixture(cleanup, { failure: 'blocked-create' })
  fixture.env.PG_CREATE_TIMEOUT_SECONDS = '1'
  const child = launch(fixture)
  const result = await collectExit(child, await captureChildOutput(child))
  const dockerLog = await readFile(fixture.dockerLog, 'utf8')
  assert.equal(result.code, 124, result.text)
  assert.include(result.text, 'within 1 seconds')
  await waitForFile(fixture.dockerTerminated)
  assert.match(dockerLog, /^container create --pull=never /m)
  assert.match(dockerLog, /container ls -aq .*label=org\.kevinjohn\.request-dedup\.invocation=/)
  assert.include(dockerLog, 'container rm -fv fixture-container')
  assert.isFalse(existsSync(fixture.created))
  assert.isFalse(
    readdirSync(fixture.directory).some((name) => name.startsWith('request-dedup-pg-create.'))
  )
}).timeout(10_000)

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

test('changed-check timeout lets the PostgreSQL launcher clean up its stubborn test process and container', async ({
  cleanup,
  assert,
}) => {
  const fixture = await makeFixture(cleanup, { stubbornTest: true })
  const checkout = path.join(fixture.directory, 'checkout')
  await mkdir(path.join(checkout, 'bin'), { recursive: true })
  await mkdir(path.join(checkout, 'tests'))
  for (const file of ['pg.sh', 'check_changed.ts', 'check_changed_plan.ts']) {
    await writeFile(
      path.join(checkout, 'bin', file),
      await readFile(path.join(repoRoot, 'bin', file))
    )
  }
  await symlink(path.join(repoRoot, 'node_modules'), path.join(checkout, 'node_modules'), 'dir')
  await writeFile(path.join(checkout, '.gitignore'), 'node_modules\n')
  await writeFile(path.join(checkout, 'package.json'), '{"type":"module"}')
  await writeFile(
    path.join(checkout, 'tsconfig.json'),
    '{"compilerOptions":{"rewriteRelativeImportExtensions":true}}'
  )
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: checkout, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('add', '.')
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Fixture baseline'
  )
  const base = git('rev-parse', 'HEAD')
  await writeFile(
    path.join(checkout, 'tests/postgres.spec.ts'),
    '// Select the managed PostgreSQL step.\n'
  )
  const hook = path.join(fixture.directory, 'deadline.cjs')
  await writeFile(
    hook,
    `
    const { existsSync } = require('node:fs')
    const timeout = global.setTimeout
    global.setTimeout = (callback, delay, ...args) => {
      if (delay !== 900000 || !String(process.argv[1]).endsWith('check_changed.ts')) {
        return timeout(callback, delay, ...args)
      }
      const timer = setInterval(() => {
        if (!existsSync(${JSON.stringify(fixture.testPid)})) return
        clearInterval(timer)
        callback(...args)
      }, 20)
      timer.unref()
      return timer
    }
  `
  )
  const child = spawn(
    process.execPath,
    ['--import=@poppinss/ts-exec', 'bin/check_changed.ts', '--static', base],
    {
      cwd: checkout,
      detached: true,
      env: { ...fixture.env, NODE_OPTIONS: `--require=${hook}`, TS_EXEC_PWD: checkout },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  )
  fixture.child = child
  const resultPromise = collectExit(child, await captureChildOutput(child))
  const pid = await waitForPid(fixture.testPid)
  const result = await resultPromise
  assert.equal(result.code, 1, result.text)
  assert.include(result.text, 'fail postgres tests (Docker required)')
  assert.include(result.text, 'stopped after 15 minutes')
  assert.notInclude(result.text, 'cleanup failed')
  assert.isTrue(await isGone(pid))
  assert.isTrue(existsSync(fixture.testTerminated))
  assert.isFalse(existsSync(fixture.created))
  assert.match(await readFile(fixture.dockerLog, 'utf8'), /container rm -fv [0-9a-f]{12,64}/)
}).timeout(20_000)
