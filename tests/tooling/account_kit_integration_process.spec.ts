import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@japa/runner'
import { collectExit, captureChildOutput } from './child_process.ts'

const integrationScript = fileURLToPath(
  new URL('../../bin/account_kit_integration.sh', import.meta.url)
)

test('candidate archive override pins the resolved archive and prints its digest', async ({
  assert,
  cleanup,
}) => {
  // Resolved, as the script resolves the archive path (macOS tmpdir is a symlink).
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'duplicate-request-guard-kit-candidate-'))
  )
  cleanup(() => rm(root, { recursive: true, force: true }))
  const commands = join(root, 'commands')
  await mkdir(commands)
  await mkdir(join(root, 'candidates'))
  const archive = join(root, 'candidates/account-kit.tgz')
  await writeFile(archive, 'candidate archive bytes')
  const digest = createHash('sha256').update('candidate archive bytes').digest('hex')
  await symlink(process.execPath, join(commands, 'node'))
  const writeCommand = (name: string, body: string) =>
    writeFile(join(commands, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  // Stop at the install with the staged manifest, and model a host with no sha256sum (macOS).
  await writeCommand(
    'pnpm',
    `node -e 'console.log("dependency=" + require("./package.json").devDependencies["@kevinjohn/adonisjs-account-kit"])'\nexit 3`
  )
  await writeCommand('sha256sum', 'exit 127')

  const child = spawn('/bin/bash', [integrationScript, 'source'], {
    cwd: join(root, 'candidates'),
    env: {
      ...process.env,
      PATH: `${commands}:${process.env.PATH}`,
      ACCOUNT_KIT_ARCHIVE: 'account-kit.tgz',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const result = await collectExit(child, await captureChildOutput(child))

  assert.equal(result.code, 3, result.text)
  assert.include(result.text, `Account Kit candidate archive: ${archive}`)
  assert.include(result.text, `Account Kit candidate SHA-256: ${digest}`)
  assert.include(result.text, `dependency=file:${archive}`)
})
