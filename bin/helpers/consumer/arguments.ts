/*
 * @kevinjohn/adonisjs-request-deduplication
 *
 * (c) 2026 Kevinjohn Gallagher
 *
 * For the full copyright and license information, please view the LICENSE.md
 * file that was distributed with this source code.
 */

export type Profile = 'floor' | 'latest'
export type Database = 'sqlite' | 'pg'

/** A caller input diagnostic whose message is safe for the CLI to display. */
export class ConsumerUsageError extends Error {}

const usage =
  'Usage: node bin/test_consumer.ts [--profile=floor|latest|all] [--database=sqlite|pg|all]'

/** Read `--profile` and `--database`, each at most once; both default to `all`. */
export function parseConsumerArguments(argv: string[]) {
  const options = new Map<string, string>()
  for (const argument of argv) {
    const match = argument.match(/^--(profile|database)=(.+)$/)
    if (!match || options.has(match[1])) throw new ConsumerUsageError(usage)
    options.set(match[1], match[2])
  }
  const profile = options.get('profile') ?? 'all'
  const database = options.get('database') ?? 'all'
  if (
    !['floor', 'latest', 'all'].includes(profile) ||
    !['sqlite', 'pg', 'all'].includes(database)
  ) {
    throw new ConsumerUsageError(usage)
  }
  return {
    profiles: profile === 'all' ? ['floor', 'latest'] : [profile as Profile],
    databases: database === 'all' ? ['sqlite', 'pg'] : [database as Database],
  } as { profiles: Profile[]; databases: Database[] }
}
