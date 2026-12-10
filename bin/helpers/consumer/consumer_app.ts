import assert from 'node:assert/strict'
import { readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { copyFixture } from './fixture.ts'
import { runCommand } from './harness.ts'
import {
  type Database,
  type Profile,
  databases,
  fixtureRoot,
  packageName,
  readConsumerEnvironment,
  repoRoot,
  tempRoot,
} from './settings.ts'

const floorPeers = {
  '@adonisjs/core': '7.0.0',
  '@adonisjs/lucid': '22.0.0',
  'typescript': '5.9.3',
}

async function installPackedPackage(appRoot: string, archive: string, profile: Profile) {
  const manifestPath = join(appRoot, 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.dependencies[packageName] = `file:${archive}`
  if (profile === 'floor') {
    for (const [name, version] of Object.entries(floorPeers)) {
      manifest.dependencies[name] = version
    }
    manifest.devDependencies.typescript6 = 'npm:typescript@6.0.3'
  } else {
    manifest.dependencies['@adonisjs/core'] = '^7.0.0'
    manifest.dependencies['@adonisjs/lucid'] = '^22.0.0'
    manifest.devDependencies.typescript5 = 'npm:typescript@5.9.3'
    manifest.devDependencies.typescript = '^6.0.3'
  }
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  runCommand({
    command: 'pnpm',
    args: ['install', '--no-frozen-lockfile'],
    cwd: appRoot,
  })
}

async function inspectInstalledPackage(appRoot: string, archive: string) {
  const packageRoot = join(appRoot, 'node_modules', packageName)
  const installedPath = await realpath(packageRoot)
  const appModules = await realpath(join(appRoot, 'node_modules'))
  const sourceRoot = await realpath(repoRoot)
  assert.ok(installedPath.startsWith(`${appModules}${sep}`))
  assert.ok(!installedPath.startsWith(`${sourceRoot}${sep}`))

  const metadata = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
  assert.equal(metadata.name, packageName)
  const storeEntries = await readdir(join(appModules, '.pnpm'))
  const copies = storeEntries.filter((entry) =>
    entry.startsWith('@kevinjohn+adonisjs-request-deduplication@')
  )
  assert.equal(copies.length, 1, `Expected one installed package copy; found ${copies.length}`)
  const archiveFiles = runCommand({
    command: 'tar',
    args: ['-tzf', archive],
    cwd: appRoot,
  })
    .split('\n')
    .filter(Boolean)
  assert.ok(archiveFiles.includes('package/build/index.js'))
  assert.ok(archiveFiles.includes('package/build/index.d.ts'))
  assert.ok(archiveFiles.includes('package/build/stubs/main.js'))
  assert.ok(
    archiveFiles.includes('package/build/stubs/make/migration/create_request_receipts_table.stub')
  )
  assert.ok(!archiveFiles.some((file) => /package\/(?:src|tests|bin)\//.test(file)))
  return { installedPath, version: metadata.version }
}

async function verifyPublicApi(appRoot: string, environment: NodeJS.ProcessEnv, profile: Profile) {
  const packageCheck = `import assert from 'node:assert/strict'
const root = await import('${packageName}')
await import('${packageName}/types')
assert.equal(typeof root.configure, 'function')
assert.equal(typeof root.requestDeduplicator.execute, 'function')
assert.equal(typeof root.RECEIPTS_TABLE, 'string')
try {
  await import('${packageName}/src/receipts.js')
  throw new Error('Unexported package internals must reject')
} catch (error) {
  assert.equal(error.code, 'ERR_PACKAGE_PATH_NOT_EXPORTED')
}
try {
  import.meta.resolve('@adonisjs/assembler')
  throw new Error('The consumer runtime unexpectedly resolved Assembler')
} catch (error) {
  assert.equal(error.code, 'ERR_MODULE_NOT_FOUND')
}
`
  await writeFile(join(appRoot, 'verify_package.mjs'), packageCheck)
  runCommand({ command: process.execPath, args: ['verify_package.mjs'], cwd: appRoot, environment })

  const compilers = [
    ['typescript', profile === 'floor' ? '5.9.3' : '6.x'],
    [profile === 'floor' ? 'typescript6' : 'typescript5', profile === 'floor' ? '6.0.3' : '5.9.3'],
  ] as const
  for (const [name, version] of compilers) {
    const compiler = `node_modules/${name}/bin/tsc`
    if (version) {
      const actual = runCommand({
        command: process.execPath,
        args: [compiler, '--version'],
        cwd: appRoot,
        environment,
      }).trim()
      if (version === '6.x') {
        assert.match(actual, /^Version 6\.\d+\.\d+$/)
      } else {
        assert.equal(actual, `Version ${version}`)
      }
    }
    runCommand({
      command: process.execPath,
      args: [compiler, '--noEmit'],
      cwd: appRoot,
      environment,
    })
  }
}

function runConsumerDatabase(appRoot: string, database: Database, profile: Profile) {
  const environment = readConsumerEnvironment(appRoot, database)
  environment.PROFILE = profile
  const output = stripVTControlCharacters(
    runCommand({
      command: process.execPath,
      args: ['--import=@poppinss/ts-exec', 'consumer.ts'],
      cwd: appRoot,
      environment,
    })
  )
  assert.match(output, /Packed consumer migrated, executed/)
  console.log(`Installed consumer passed (${profile}, ${database})`)
}

export async function runConsumerApp(archive: string, profile: Profile) {
  const appRoot = join(tempRoot, profile)
  await copyFixture(fixtureRoot, appRoot)
  await installPackedPackage(appRoot, archive, profile)
  const installed = await inspectInstalledPackage(appRoot, archive)
  const environment = readConsumerEnvironment(appRoot, 'sqlite')
  environment.PROFILE = profile
  await verifyPublicApi(appRoot, environment, profile)
  for (const database of databases) runConsumerDatabase(appRoot, database, profile)
  return { appRoot, ...installed }
}
