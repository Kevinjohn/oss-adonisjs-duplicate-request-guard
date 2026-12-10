/*
 * @kevinjohn/adonisjs-request-deduplication
 *
 * (c) 2026 Kevinjohn Gallagher
 *
 * For the full copyright and license information, please view the LICENSE.md
 * file that was distributed with this source code.
 */

import { copyFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fixtureFiles } from './settings.ts'

/** Copy only the checked-in inputs needed to build the isolated consumer application. */
export async function copyFixture(source: string, destination: string) {
  await mkdir(destination, { recursive: true })
  for (const file of fixtureFiles) await copyFile(join(source, file), join(destination, file))
  await mkdir(join(destination, 'tmp'), { recursive: true })
}
