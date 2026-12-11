import { checkExitCodes } from '../../../tests/fixtures/release_consumer/check_exit_codes.ts'
import { ConsumerUsageError, type Database, type Profile } from './arguments.ts'
import { ConsumerCommandError } from './harness.ts'
import { ConsumerProfileError } from './profile_error.ts'

type FixtureCheck = keyof typeof checkExitCodes
type CompilerVersion = '5.9.3' | '6.0.3' | '6.x'

export type ConsumerCheck =
  | FixtureCheck
  | 'build candidate package'
  | 'pack candidate archive'
  | 'copy consumer fixture'
  | 'install candidate in consumer'
  | 'list packed archive files'
  | 'verify packed exports and installed package'
  | 'verify installed peer resolution'
  | `verify TypeScript ${CompilerVersion} version`
  | `typecheck with TypeScript ${CompilerVersion}`
  | 'run consumer application'
  | 'verify consumer runtime completion'
  | 'create PostgreSQL consumer schema'
  | 'remove PostgreSQL consumer schema'
  | 'check Docker container name'
  | 'inspect PostgreSQL Docker image'
  | 'pull PostgreSQL Docker image'
  | 'find owned PostgreSQL container'
  | 'verify owned PostgreSQL container ID during cleanup'
  | 'remove owned PostgreSQL container'
  | 'probe PostgreSQL readiness'
  | 'PostgreSQL 16 readiness deadline expired'
  | 'check managed PostgreSQL server version'
  | 'create PostgreSQL container'
  | 'verify newly created PostgreSQL container ID'
  | 'start PostgreSQL container'
  | 'remove PostgreSQL credential directory'

export type ConsumerPhase =
  | 'candidate package build'
  | `${Profile} installed consumer`
  | 'managed PostgreSQL startup'
  | 'managed PostgreSQL cleanup'

const fixtureChecks = Object.keys(checkExitCodes) as FixtureCheck[]

/** Associates a fixed check name and optional database with a private failure. */
export class ConsumerCheckError extends Error {
  constructor(
    readonly check: ConsumerCheck,
    readonly database: Database | undefined,
    cause?: unknown
  ) {
    super(check, { cause })
  }
}

/** Give a check a fixed, log-safe name at the boundary that owns it. */
export async function runConsumerCheck<T>(
  check: ConsumerCheck,
  action: () => T | Promise<T>,
  database?: Database
): Promise<T> {
  if (check === 'build candidate package' || check === 'install candidate in consumer') {
    console.log(`Installed-consumer check: ${check}`)
  }
  try {
    return await action()
  } catch (error) {
    if (error instanceof ConsumerUsageError || error instanceof ConsumerCheckError) throw error
    const fixtureCheck =
      check === 'run consumer application' && error instanceof ConsumerCommandError
        ? fixtureChecks.find((name) => checkExitCodes[name] === error.normalExitCode)
        : undefined
    throw new ConsumerCheckError(fixtureCheck ?? check, database, error)
  }
}

function describeFailure(error: unknown, profile?: Profile, selectedDatabase?: Database): string[] {
  if (error instanceof ConsumerProfileError) {
    return describeFailure(error.cause, error.profile, selectedDatabase)
  }
  if (error instanceof AggregateError) {
    return error.errors.flatMap((failure) => describeFailure(failure, profile, selectedDatabase))
  }
  if (error instanceof ConsumerUsageError) return [error.message]
  if (!(error instanceof ConsumerCheckError)) return []

  const database = error.database ?? selectedDatabase
  const context = [profile && `profile=${profile}`, database && `database=${database}`]
    .filter(Boolean)
    .join(', ')
  const outcome = error.cause instanceof ConsumerCommandError ? `; ${error.cause.message}` : ''
  return [`${error.check}${context ? ` (${context})` : ''}${outcome}`]
}

/** Render only diagnostics owned by the gate. Raw exceptions and child output stay private. */
export function reportConsumerFailure(
  phase: ConsumerPhase,
  error: unknown,
  profile?: Profile,
  database?: Database
) {
  const details = describeFailure(error, profile, database)
  console.error(
    `Installed-consumer gate failed during ${phase}${details.length ? `: ${details.join(' | ')}` : ''}`
  )
}
