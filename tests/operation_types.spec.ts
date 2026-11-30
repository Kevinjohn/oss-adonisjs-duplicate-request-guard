import { test } from '@japa/runner'
import type { ExecuteInput, Operation, ReplayRedaction, RequestIdentity } from '../index.ts'

function acceptOperation<Payload, Authorization, Result>(
  operation: Operation<Payload, Authorization, Result>
) {
  return operation
}

test('the authorization parser is required only when authorization excludes undefined', ({
  expectTypeOf,
}) => {
  expectTypeOf<Operation<{}, string, string>>()
    .toHaveProperty('parseAuthorization')
    .toEqualTypeOf<(raw: unknown) => string>()
  expectTypeOf<Operation<{}, undefined, null>>()
    .toHaveProperty('parseAuthorization')
    .toEqualTypeOf<((raw: unknown) => undefined) | undefined>()

  const parserless: Operation<{}, undefined, null> = {
    name: 'typed.parserless',
    authorizeAccess() {},
    replayVisibility: 'covered-by-access',
    work(_context, authorization) {
      expectTypeOf(authorization).toEqualTypeOf<undefined>()
      return null
    },
  }
  expectTypeOf(parserless).toMatchTypeOf<Operation<{}, undefined, null>>()
})

test('the parser infers the authorization type passed to both execution callbacks', ({
  expectTypeOf,
}) => {
  const inferred = acceptOperation({
    name: 'typed.inferred',
    authorizeAccess() {},
    replayVisibility: 'covered-by-access',
    parseAuthorization: () => 'proof',
    authorizeExecute(_context, authorization) {
      expectTypeOf(authorization).toEqualTypeOf<string>()
    },
    work(_context, authorization) {
      expectTypeOf(authorization).toEqualTypeOf<string>()
      return authorization.toUpperCase()
    },
  })
  expectTypeOf(inferred.work).returns.toEqualTypeOf<Promise<string> | string>()
  expectTypeOf<ExecuteInput<{}>>()
    .toHaveProperty('requestIdentity')
    .toEqualTypeOf<RequestIdentity>()
})

test('operations require one replay policy and type the matched identity and redaction', ({
  expectTypeOf,
}) => {
  type NoteOperation = Operation<{ body: string }, undefined, { noteId: number }>
  const callbacks = {
    name: 'typed.replay',
    authorizeAccess() {},
    work: () => ({ noteId: 1 }),
  }
  const attested = { ...callbacks, replayVisibility: 'covered-by-access' } as const
  const checked: NoteOperation = {
    ...callbacks,
    authorizeReplay({ payload }, result, requestIdentity) {
      expectTypeOf(payload).toEqualTypeOf<{ body: string }>()
      expectTypeOf(result).toEqualTypeOf<{ noteId: number }>()
      expectTypeOf(requestIdentity).toEqualTypeOf<Readonly<RequestIdentity>>()
      return { action: 'redact', result }
    },
  }
  const both = { ...attested, authorizeReplay: checked.authorizeReplay }
  const unsupported = { ...callbacks, replayVisibility: 'always' } as const
  const invalidRedaction = {
    ...callbacks,
    authorizeReplay: (): ReplayRedaction<string> => ({ action: 'redact', result: 'note' }),
  }
  expectTypeOf(attested).toMatchTypeOf<NoteOperation>()
  expectTypeOf(callbacks).not.toMatchTypeOf<NoteOperation>()
  expectTypeOf(both).not.toMatchTypeOf<NoteOperation>()
  expectTypeOf(unsupported).not.toMatchTypeOf<NoteOperation>()
  expectTypeOf(invalidRedaction).not.toMatchTypeOf<NoteOperation>()
})
