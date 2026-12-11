import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from '@japa/runner'
import { repoRoot } from '../../bin/helpers/consumer/settings.ts'

function runGate(args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number | string | null; stdout: string; stderr: string }>(
    (resolve) => {
      execFile(
        process.execPath,
        ['--import=@poppinss/ts-exec', 'bin/test_consumer.ts', ...args],
        { cwd: repoRoot, env, timeout: 5_000 },
        (error, stdout, stderr) =>
          resolve({ code: error ? (error.code ?? null) : 0, stdout, stderr })
      )
    }
  )
}

test('consumer CLI reports a failed subprocess without logging its output', async ({ assert }) => {
  const directory = await mkdtemp(join(tmpdir(), 'dedup-diagnostics-'))
  const commands = join(directory, 'bin')
  const consumerTemp = join(directory, 'consumer-tmp')
  const password = 'example diagnostic password'
  const connectionString = 'postgresql://fixture:example-password@localhost/fixture'
  const token = 'example-diagnostic-token'
  try {
    await mkdir(commands)
    await mkdir(consumerTemp)
    await writeFile(
      join(commands, 'pnpm'),
      `#!/bin/sh
[ "$1" = build ] || exit 99
printf '%s\n' "$DB_PASSWORD" "$DATABASE_URL"
printf '%s\n' "$CI_TEST_TOKEN" "::error::unexpected child output" >&2
exit 17
`,
      { mode: 0o700 }
    )
    const result = await runGate(['--profile=floor', '--database=pg'], {
      ...process.env,
      PATH: `${commands}${delimiter}${process.env.PATH ?? ''}`,
      TMPDIR: consumerTemp,
      DB_PASSWORD: password,
      DATABASE_URL: connectionString,
      CI_TEST_TOKEN: token,
    })
    assert.equal(result.code, 1)
    assert.equal(
      result.stderr.trim(),
      'Installed-consumer gate failed during candidate package build: build candidate package (profile=floor, database=pg); exit 17'
    )
    for (const canary of [password, connectionString, token, '::error::unexpected child output']) {
      assert.notInclude(`${result.stdout}${result.stderr}`, canary)
    }
    assert.deepEqual(await readdir(consumerTemp), [])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('consumer CLI retains usage errors without echoing invalid argument values', async ({
  assert,
}) => {
  const result = await runGate(['--database=example-invalid-value'], process.env)
  assert.equal(result.code, 1)
  assert.equal(result.stdout, '')
  assert.equal(
    result.stderr.trim(),
    'Installed-consumer gate failed during candidate package build: Usage: node bin/test_consumer.ts [--profile=floor|latest|all] [--database=sqlite|pg|all]'
  )
})

test('consumer CLI uses the phase alone for unknown errors', async ({ assert }) => {
  const directory = await mkdtemp(join(tmpdir(), 'dedup-diagnostics-fallback-'))
  const file = join(directory, 'not-a-directory')
  try {
    await writeFile(file, '')
    const result = await runGate(['--database=sqlite'], { ...process.env, TMPDIR: file })
    assert.equal(result.code, 1)
    assert.equal(result.stdout, '')
    assert.equal(
      result.stderr.trim(),
      'Installed-consumer gate failed during candidate package build\nInstalled-consumer temporary directory cleanup failed'
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
