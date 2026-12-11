import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from '@japa/runner'

test('installed peer resolution matches the selected profile', () => {
  const packageName = '@kevinjohn/adonisjs-request-deduplication'
  const profile = process.env.CONSUMER_PEER_PROFILE
  assert.ok(
    profile === 'floor' || profile === 'latest',
    'CONSUMER_PEER_PROFILE must be floor or latest'
  )

  const appContext = new URL('../package.json', import.meta.url)
  const candidatePackage = new URL(`../node_modules/${packageName}/package.json`, import.meta.url)
  const candidateContext = pathToFileURL(realpathSync(fileURLToPath(candidatePackage)))

  function packageInfo(context: URL, name: string) {
    let directory = dirname(fileURLToPath(import.meta.resolve(name, context)))
    while (directory !== dirname(directory)) {
      const manifestPath = join(directory, 'package.json')
      if (existsSync(manifestPath)) {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          name: string
          version: string
        }
        if (manifest.name === name) {
          return { version: manifest.version, path: realpathSync(directory) }
        }
      }
      directory = dirname(directory)
    }
    throw new Error('Package resolution metadata is missing')
  }

  function satisfiesPeer(version: string, range: string) {
    return range.split('||').some((part) => {
      const match = part.trim().match(/^\^(\d+)\.(\d+)\.(\d+)$/)
      if (!match) return false
      const floor = match.slice(1).map(Number)
      const actual = version.split('.').map(Number)
      return (
        actual[0] === floor[0] &&
        (actual[1] > floor[1] || (actual[1] === floor[1] && actual[2] >= floor[2]))
      )
    })
  }

  const candidate = JSON.parse(readFileSync(candidatePackage, 'utf8')) as {
    peerDependencies: Record<string, string>
  }
  for (const name of ['@adonisjs/core', '@adonisjs/lucid', 'typescript']) {
    const app = packageInfo(appContext, name)
    const peer = packageInfo(candidateContext, name)
    assert.equal(peer.version, app.version)
    assert.equal(peer.path, app.path)
    assert.ok(
      satisfiesPeer(peer.version, candidate.peerDependencies[name]),
      `${name} must satisfy the published peer range`
    )
  }

  if (profile === 'floor') {
    assert.equal(packageInfo(candidateContext, '@adonisjs/core').version, '7.0.0')
    assert.equal(packageInfo(candidateContext, '@adonisjs/lucid').version, '22.0.0')
    assert.equal(packageInfo(candidateContext, 'typescript').version, '5.9.3')
  } else {
    assert.match(packageInfo(candidateContext, 'typescript').version, /^6\./)
  }

  assert.throws(() => import.meta.resolve('@adonisjs/assembler', candidateContext), {
    code: 'ERR_MODULE_NOT_FOUND',
  })
})
