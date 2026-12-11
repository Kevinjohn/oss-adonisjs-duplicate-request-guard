import { execute as executeOld } from 'old-duplicate-request-guard'
import { test } from '@japa/runner'
import { requestDeduplicator, type ExecuteInput } from '@kevinjohn/adonisjs-request-deduplication'
import type { QueryClientContract } from '@adonisjs/lucid/types/database'
import { recordDiagnosticFailure, runConsumer } from '../consumer.ts'

test('both package declarations preserve inferred authorization and result types', ({
  expectTypeOf,
}) => {
  async function verifyInference(
    client: QueryClientContract,
    input: ExecuteInput<{ body: string }>
  ) {
    const { requestIdentity, ...baseInput } = input
    const old = await executeOld(
      client,
      {
        name: 'old.inferred',
        authorizeAccess() {},
        parseAuthorization: () => 'proof',
        work({ payload }, proof) {
          expectTypeOf(proof).toEqualTypeOf<string>()
          return { text: payload.body + proof.toUpperCase() }
        },
      },
      { ...baseInput, command: requestIdentity }
    )
    const current = await requestDeduplicator.execute(
      client,
      {
        name: 'current.inferred',
        authorizeAccess() {},
        replayVisibility: 'covered-by-access',
        parseAuthorization: () => 'proof',
        work({ payload }, proof) {
          expectTypeOf(proof).toEqualTypeOf<string>()
          return { text: payload.body + proof.toUpperCase() }
        },
      },
      input
    )
    expectTypeOf(old.result.text).toEqualTypeOf<string>()
    expectTypeOf(current.result.text).toEqualTypeOf<string>()
  }

  void verifyInference
})

// The consumer supervisor or smoke workflow owns the process deadline.
test('installed package configures, migrates, and replays requests', async () => {
  try {
    await runConsumer()
  } catch (error) {
    recordDiagnosticFailure(error)
    throw error instanceof Error && 'cause' in error ? error.cause : error
  }
}).timeout(0)
