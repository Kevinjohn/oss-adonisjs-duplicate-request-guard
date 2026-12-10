import { ConsumerUsageError, type Database, type Profile } from './arguments.ts'
import { ConsumerCommandError } from './harness.ts'

/** Associates a fixed check name and optional database with a private failure. */
export class ConsumerCheckError extends Error {
  constructor(
    readonly check: string,
    readonly database: Database | undefined,
    cause?: unknown
  ) {
    super(check, { cause })
  }
}

/** Give a check a fixed, log-safe name at the boundary that owns it. */
export async function runConsumerCheck<T>(
  check: string | ((error: unknown) => string),
  action: () => T | Promise<T>,
  database?: Database
): Promise<T> {
  try {
    return await action()
  } catch (error) {
    if (error instanceof ConsumerUsageError || error instanceof ConsumerCheckError) throw error
    throw new ConsumerCheckError(typeof check === 'string' ? check : check(error), database, error)
  }
}

function describeFailure(error: unknown, profile?: Profile, selectedDatabase?: Database): string[] {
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
  phase: string,
  error: unknown,
  profile?: Profile,
  database?: Database
) {
  const details = describeFailure(error, profile, database)
  console.error(
    `Installed-consumer gate failed during ${phase}${details.length ? `: ${details.join(' | ')}` : ''}`
  )
}
