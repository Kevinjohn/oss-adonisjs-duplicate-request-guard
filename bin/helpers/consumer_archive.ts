import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export interface CandidateArchive {
  path: string
  sha256: string
  name: string
  version: string
}

const digestPattern = /^[a-f0-9]{64}$/

function run(command: string, args: string[]) {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  if (result.error || result.status !== 0) {
    throw new Error(`${command} failed while verifying the candidate archive`, {
      cause: result.error,
    })
  }
  return result.stdout
}

export async function suppliedCandidateArchive(
  expectedName: string,
  expectedVersion: string
): Promise<CandidateArchive | undefined> {
  const path = process.env.SUITE_CANDIDATE_TARBALL
  const expectedSha256 = process.env.SUITE_CANDIDATE_SHA256
  if (path === undefined && expectedSha256 === undefined) return undefined
  if (!path || !expectedSha256 || !isAbsolute(path) || !digestPattern.test(expectedSha256)) {
    throw new Error('SUITE_CANDIDATE_TARBALL and SUITE_CANDIDATE_SHA256 must be supplied together')
  }
  const archive = await realpath(path)
  const bytes = await readFile(archive)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (sha256 !== expectedSha256) throw new Error('Candidate archive SHA-256 mismatch')
  const listing = run('tar', ['-tzf', archive]).split('\n').filter(Boolean)
  if (
    listing.length === 0 ||
    listing.some(
      (entry) =>
        !entry.startsWith('package/') ||
        entry
          .split('/')
          .some((segment) => segment === '..' || segment === '.' || segment === 'node_modules')
    )
  ) {
    throw new Error('Candidate archive contains invalid package paths')
  }
  const metadata = JSON.parse(run('tar', ['-xOzf', archive, 'package/package.json'])) as {
    name?: string
    version?: string
  }
  if (metadata.name !== expectedName || metadata.version !== expectedVersion) {
    throw new Error('Candidate archive package metadata mismatch')
  }
  return { path: archive, sha256, name: metadata.name, version: metadata.version }
}

export async function verifyInstalledCandidate(archive: CandidateArchive, installedPath: string) {
  const currentSha256 = createHash('sha256')
    .update(await readFile(archive.path))
    .digest('hex')
  if (currentSha256 !== archive.sha256) {
    throw new Error('Candidate archive SHA-256 changed during consumer verification')
  }
  const temporary = await mkdtemp(join(tmpdir(), 'suite-consumer-proof-'))
  try {
    run('tar', ['-xzf', archive.path, '-C', temporary])
    const metadata = JSON.parse(
      await readFile(join(temporary, 'package', 'package.json'), 'utf8')
    ) as { name?: string; version?: string }
    if (metadata.name !== archive.name || metadata.version !== archive.version) {
      throw new Error('Candidate archive package metadata changed during consumer verification')
    }
    const packedFiles = await readPackageFiles(join(temporary, 'package'))
    const installedFiles = await readPackageFiles(installedPath)
    if (packedFiles.size !== installedFiles.size) {
      throw new Error('Installed package does not match the candidate archive')
    }
    for (const [path, packed] of packedFiles) {
      const installed = installedFiles.get(path)
      if (
        !installed ||
        packed.kind !== installed.kind ||
        (packed.kind === 'file' &&
          installed.kind === 'file' &&
          !packed.content.equals(installed.content)) ||
        (packed.kind === 'symlink' &&
          installed.kind === 'symlink' &&
          packed.target !== installed.target)
      ) {
        throw new Error('Installed package does not match the candidate archive')
      }
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

type PackageFile =
  { kind: 'directory' } | { kind: 'file'; content: Buffer } | { kind: 'symlink'; target: string }

async function readPackageFiles(root: string, parent = ''): Promise<Map<string, PackageFile>> {
  const files = new Map<string, PackageFile>()
  for (const entry of await readdir(join(root, parent), { withFileTypes: true })) {
    if (!parent && entry.name === 'node_modules') continue
    const path = parent ? `${parent}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      files.set(path, { kind: 'directory' })
      for (const [childPath, child] of await readPackageFiles(root, path)) {
        files.set(childPath, child)
      }
    } else if (entry.isFile()) {
      files.set(path, { kind: 'file', content: await readFile(join(root, path)) })
    } else if (entry.isSymbolicLink()) {
      files.set(path, { kind: 'symlink', target: await readlink(join(root, path)) })
    } else {
      throw new Error(`Unsupported installed package entry: ${path}`)
    }
  }
  return files
}

export async function writeConsumerEvidence(
  archive: CandidateArchive,
  profile: string,
  database: string
) {
  const path = process.env.SUITE_CONSUMER_EVIDENCE
  if (!path) return
  if (!isAbsolute(path)) throw new Error('SUITE_CONSUMER_EVIDENCE must be an absolute path')
  await writeFile(
    path,
    `${JSON.stringify(
      {
        name: archive.name,
        version: archive.version,
        sha256: archive.sha256,
        archives: { [archive.name]: archive.sha256 },
        profile,
        database,
      },
      null,
      2
    )}\n`
  )
}
