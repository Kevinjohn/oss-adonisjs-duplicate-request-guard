import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '@japa/runner'
import {
  suppliedCandidateArchive,
  verifyInstalledCandidate,
  writeConsumerEvidence,
} from '../../bin/helpers/consumer_archive.ts'

test.group('consumer candidate archive', (group) => {
  let directory: string
  let archive: string
  let packageRoot: string
  const originalPath = process.env.SUITE_CANDIDATE_TARBALL
  const originalSha = process.env.SUITE_CANDIDATE_SHA256
  const originalEvidence = process.env.SUITE_CONSUMER_EVIDENCE

  group.each.setup(async () => {
    directory = await mkdtemp(join(tmpdir(), 'consumer-candidate-'))
    packageRoot = join(directory, 'package')
    await mkdir(packageRoot)
    await writeFile(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: 'sample-package', version: '1.2.3' })
    )
    await writeFile(join(packageRoot, 'index.js'), 'export const value = 1\n')
    archive = join(directory, 'candidate.tgz')
    execFileSync('tar', ['-czf', archive, '-C', directory, 'package'])
    process.env.SUITE_CANDIDATE_TARBALL = archive
    process.env.SUITE_CANDIDATE_SHA256 = createHash('sha256')
      .update(await readFile(archive))
      .digest('hex')
  })
  group.each.teardown(async () => {
    if (originalPath === undefined) delete process.env.SUITE_CANDIDATE_TARBALL
    else process.env.SUITE_CANDIDATE_TARBALL = originalPath
    if (originalSha === undefined) delete process.env.SUITE_CANDIDATE_SHA256
    else process.env.SUITE_CANDIDATE_SHA256 = originalSha
    if (originalEvidence === undefined) delete process.env.SUITE_CONSUMER_EVIDENCE
    else process.env.SUITE_CONSUMER_EVIDENCE = originalEvidence
    await rm(directory, { recursive: true, force: true })
  })

  test('accepts the exact archive and proves installed files match', async ({ assert }) => {
    const candidate = await suppliedCandidateArchive('sample-package', '1.2.3')
    assert.isDefined(candidate)
    const installed = join(directory, 'installed')
    await mkdir(installed)
    await writeFile(
      join(installed, 'package.json'),
      await readFile(join(packageRoot, 'package.json'))
    )
    await writeFile(join(installed, 'index.js'), await readFile(join(packageRoot, 'index.js')))
    await mkdir(join(installed, 'node_modules'))
    await writeFile(join(installed, 'node_modules', 'peer-link'), 'pnpm metadata')
    await verifyInstalledCandidate(candidate!, installed)
    process.env.SUITE_CONSUMER_EVIDENCE = join(directory, 'evidence.json')
    await writeConsumerEvidence(candidate!, 'floor', 'sqlite')
    assert.deepEqual(JSON.parse(await readFile(process.env.SUITE_CONSUMER_EVIDENCE, 'utf8')), {
      name: candidate!.name,
      version: candidate!.version,
      sha256: candidate!.sha256,
      archives: { [candidate!.name]: candidate!.sha256 },
      profile: 'floor',
      database: 'sqlite',
    })
    await writeFile(join(installed, 'index.js'), 'different\n')
    await assert.rejects(() => verifyInstalledCandidate(candidate!, installed), /does not match/)
  })

  test('rejects an incomplete environment pair and mismatched bytes', async ({ assert }) => {
    delete process.env.SUITE_CANDIDATE_SHA256
    await assert.rejects(
      () => suppliedCandidateArchive('sample-package', '1.2.3'),
      /SUITE_CANDIDATE_TARBALL and SUITE_CANDIDATE_SHA256 must be supplied together/
    )
    process.env.SUITE_CANDIDATE_SHA256 = '0'.repeat(64)
    await assert.rejects(
      () => suppliedCandidateArchive('sample-package', '1.2.3'),
      /SHA-256 mismatch/
    )
  })

  test('rejects a non-absolute path and wrong archive metadata', async ({ assert }) => {
    // A relative path fails the same input check as a missing digest, before any file access.
    process.env.SUITE_CANDIDATE_TARBALL = 'candidate.tgz'
    await assert.rejects(
      () => suppliedCandidateArchive('sample-package', '1.2.3'),
      /SUITE_CANDIDATE_TARBALL and SUITE_CANDIDATE_SHA256 must be supplied together/
    )
    process.env.SUITE_CANDIDATE_TARBALL = archive
    await assert.rejects(
      () => suppliedCandidateArchive('other-package', '1.2.3'),
      /metadata mismatch/
    )
  })
})
