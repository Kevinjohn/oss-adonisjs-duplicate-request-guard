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
  isAlive,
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
    signalProcess?: typeof process.kill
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
      await rm(record, { force: true })
      if (pid > 0 && (await isAlive(pid))) {
        try {
          const signal = options.signalProcess ?? process.kill
          signal(-pid, 'SIGKILL')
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

function launch(
  fixture: Fixture,
  mode: 'start' | 'test' = 'test',
  launcher = runnerPath
): ChildProcess {
  const child = spawn('bash', [launcher, mode], {
    cwd: repoRoot,
    detached: true,
    env: fixture.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  fixture.child = child
  return child
}

async function retireFixtureProcess(record: string, pid: number) {
  if (!(await isGone(pid))) return false
  await rm(record, { force: true })
  return true
}

test('retired fixture identities are never signalled during failed-assertion cleanup', async ({
  assert,
}) => {
  let cleanupFixture: (() => Promise<void>) | undefined
  const signalled: number[] = []
  const fixture = await makeFixture(
    (callback) => {
      cleanupFixture = callback
    },
    {
      failure: 'blocked-pull',
      signalProcess: (pid) => {
        signalled.push(pid)
        return true
      },
    }
  )
  try {
    const child = launch(fixture)
    const result = collectExit(child, await captureChildOutput(child))
    const pid = await waitForPid(fixture.dockerPid)
    child.kill('SIGTERM')
    await result
    assert.isTrue(await retireFixtureProcess(fixture.dockerPid, pid))
    assert.isFalse(existsSync(fixture.dockerPid))
    await assert.rejects(async () => {
      assert.fail('Simulated later assertion failure')
    }, /Simulated later assertion failure/)
  } finally {
    await cleanupFixture?.()
  }
  assert.deepEqual(signalled, [])
})

test('cleans a created container when TERM arrives before the launcher registers its PID', async ({
  cleanup,
  assert,
}) => {
  const fixture = await makeFixture(cleanup)
  const checkout = path.join(fixture.directory, 'instrumented')
  await mkdir(path.join(checkout, 'bin'), { recursive: true })
  const instrumentedLauncher = path.join(checkout, 'bin/pg.sh')
  const staged = path.join(fixture.directory, 'signal-staged')
  fixture.env.MOCK_SIGNAL_STAGED = staged
  const launcher = await readFile(runnerPath, 'utf8')
  const beforeRegistration = '  child=$!'
  assert.include(launcher, beforeRegistration)
  await writeFile(
    instrumentedLauncher,
    launcher.replace(
      beforeRegistration,
      () => `
  if [[ "$*" == "docker container create "* ]]; then
    for ((attempt=0; attempt<250; attempt++)); do
      if [[ -f "$MOCK_CREATED" ]]; then
        touch "$MOCK_SIGNAL_STAGED"
        kill -TERM "$$"
        break
      fi
      sleep 0.02
    done
  fi
${beforeRegistration}`
    )
  )
  const child = launch(fixture, 'test', instrumentedLauncher)
  const result = await collectExit(child, await captureChildOutput(child))
  assert.equal(result.code, 143, result.text)
  assert.isTrue(existsSync(staged), result.text)
  assert.isFalse(existsSync(fixture.created))
  assert.match(await readFile(fixture.dockerLog, 'utf8'), /container rm -fv fixture-container/)
  assert.isFalse(
    readdirSync(fixture.directory).some((name) => name.startsWith('request-dedup-pg-'))
  )
})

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
    assert.isTrue(await retireFixtureProcess(fixture.dockerPid, dockerPid))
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
  const exited = collectExit(child, await captureChildOutput(child))
  const pid = await waitForPid(fixture.dockerPid)
  const result = await exited
  assert.isTrue(await retireFixtureProcess(fixture.dockerPid, pid))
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
  assert.isTrue(await retireFixtureProcess(fixture.testPid, pid))
  assert.equal(result.code, 1, result.text)
  assert.include(result.text, 'fail postgres tests (Docker required)')
  assert.include(result.text, 'stopped after 15 minutes')
  assert.notInclude(result.text, 'cleanup failed')
  assert.isTrue(existsSync(fixture.testTerminated))
  assert.isFalse(existsSync(fixture.created))
  assert.match(await readFile(fixture.dockerLog, 'utf8'), /container rm -fv [0-9a-f]{12,64}/)
}).timeout(20_000)
