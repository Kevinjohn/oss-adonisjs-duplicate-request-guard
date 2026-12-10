import { execFileSync } from 'node:child_process'
import { copyFile, lstat, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export async function copyTrackedSource(root: string, source: string): Promise<string[]> {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
  const deleted = new Set(
    execFileSync('git', ['diff-files', '--name-only', '--no-renames', '--diff-filter=D', '-z'], {
      cwd: root,
      encoding: 'utf8',
    }).split('\0')
  )
  const copied: string[] = []
  for (const path of tracked) {
    const input = join(root, path)
    if (deleted.has(path)) {
      try {
        await lstat(input)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') continue
        throw error
      }
    }

    const target = join(source, path)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(input, target)
    copied.push(path)
  }
  return copied
}
