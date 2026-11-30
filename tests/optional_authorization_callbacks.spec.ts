import { test } from '@japa/runner'
import { requestDeduplicator, type Operation } from '../index.ts'
import { countRows, createDatabase, makeOperationInput, listReceipts } from './helpers.ts'

test.group('execute: replay policies and optional fresh authorisation callbacks', () => {
  for (const replay of [false, true]) {
    for (const parse of [false, true]) {
      for (const authorize of [false, true]) {
        test(`replay=${replay}, parse=${parse}, execute=${authorize}`, async ({ assert }) => {
          const { client } = await createDatabase()
          const calls: string[] = []
          const expectedAuthorization = parse ? 'parsed proof' : undefined
          const operation: Operation<{ body: string }, string | undefined, { noteId: number }> = {
            name: 'notes.optional',
            authorizeAccess: () => {
              calls.push('access')
            },
            ...(replay
              ? {
                  authorizeReplay: (_context, result) => {
                    calls.push('replay')
                    assert.deepEqual(result, { noteId: 1 })
                  },
                }
              : { replayVisibility: 'covered-by-access' }),
            ...(parse
              ? {
                  parseAuthorization: (raw) => {
                    calls.push('parse')
                    assert.equal(raw, 'opaque proof')
                    return 'parsed proof'
                  },
                }
              : {}),
            ...(authorize
              ? {
                  authorizeExecute: (_context, authorization) => {
                    calls.push('execute')
                    assert.strictEqual(authorization, expectedAuthorization)
                  },
                }
              : {}),
            work: async ({ trx, scopeId, payload }, authorization) => {
              calls.push('work')
              assert.strictEqual(authorization, expectedAuthorization)
              const [noteId] = await trx
                .table('notes')
                .insert({ scope_id: scopeId, body: payload.body })
              return { noteId: Number(noteId) }
            },
          }
          const fresh = await requestDeduplicator.execute(client, operation, {
            ...makeOperationInput(1),
            authorization: 'opaque proof',
          })
          assert.deepEqual(fresh, { replayed: false, result: { noteId: 1 } })
          assert.deepEqual(calls, [
            'access',
            ...(parse ? ['parse'] : []),
            ...(authorize ? ['execute'] : []),
            'work',
          ])
          calls.length = 0
          const again = await requestDeduplicator.execute(client, operation, {
            ...makeOperationInput(1),
            authorization: 'invalid on fresh',
          })
          assert.deepEqual(again, { replayed: true, result: fresh.result })
          assert.deepEqual(calls, ['access', ...(replay ? ['replay'] : [])])
          assert.equal(await countRows(client, 'notes'), 1)
          const [receipt] = await listReceipts(client)
          assert.equal(receipt.state, 'completed')
        })
      }
    }
  }

  test('required access still refuses operations with replay visibility covered by access', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const denied = new Error('Access denied')
    let workRuns = 0
    const operation: Operation<{ body: string }, undefined, null> = {
      name: 'notes.denied',
      replayVisibility: 'covered-by-access',
      authorizeAccess: () => {
        throw denied
      },
      work: () => {
        workRuns++
        return null
      },
    }
    const failure = await requestDeduplicator
      .execute(client, operation, makeOperationInput(1))
      .catch((error) => error)
    assert.strictEqual(failure, denied)
    assert.equal(workRuns, 0)
    assert.lengthOf(await listReceipts(client), 0)
  })
})
