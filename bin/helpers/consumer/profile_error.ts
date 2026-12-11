import type { Profile } from './arguments.ts'

/** Keeps one profile's context with its own failure through shared cleanup. */
export class ConsumerProfileError extends Error {
  constructor(
    readonly profile: Profile,
    cause: unknown
  ) {
    super('Installed consumer profile failed', { cause })
  }
}
