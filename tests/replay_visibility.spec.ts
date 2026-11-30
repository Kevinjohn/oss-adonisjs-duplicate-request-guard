import { InvalidArgumentsException } from '@adonisjs/core/exceptions'
import { test } from '@japa/runner'
import {
  E_INVALID_COMMAND_RESULT,
  requestDeduplicator,
  type Operation,
  type ReplayRedaction,
} from '../index.ts'
import { countRows, createDatabase, listReceipts, makeOperationInput } from './helpers.ts'

test.group('replay visibility', () => {
  test('redacts or denies on current object visibility while broad access still passes', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const input = makeOperationInput(1)
    type NoteResult = { noteId: number; body: string | null }
    const denied = new Error('Current role cannot read this note')
    let accessChecks = 0
    let replayChecks = 0
    const operation: Operation<typeof input.payload, undefined, NoteResult> = {
      name: 'notes.create-with-visibility',
      async authorizeAccess({ trx, actorId, scopeId }) {
        accessChecks++
        const member = await trx
          .from('memberships')
          .where({ user_id: actorId, scope_id: scopeId })
          .first()
        if (!member) throw new Error('No current membership')
      },
      async authorizeReplay({ trx, actorId, scopeId }, result, requestIdentity) {
        replayChecks++
        assert.strictEqual(this, operation)
        assert.deepEqual(requestIdentity, input.requestIdentity)
        const note = await trx.from('notes').where({ id: result.noteId, scope_id: scopeId }).first()
        const member = await trx
          .from('memberships')
          .where({ user_id: actorId, scope_id: scopeId })
          .first()
        if (!note || member.role === 'guest') throw denied
        if (member.role === 'viewer') return { action: 'redact', result: { ...result, body: null } }
      },
      async work({ trx, scopeId, payload }) {
        const [noteId] = await trx.table('notes').insert({ scope_id: scopeId, body: payload.body })
        return { noteId: Number(noteId), body: payload.body }
      },
    }

    const fresh = await requestDeduplicator.execute(client, operation, input)
    assert.deepEqual(fresh, { replayed: false, result: { noteId: 1, body: input.payload.body } })
    const receipts = await listReceipts(client)
    assert.equal(replayChecks, 0)

    await client.transaction(async (trx) => {
      const membership = () =>
        trx.from('memberships').where({ user_id: input.actorId, scope_id: input.scopeId })
      await membership().update({ role: 'viewer' })
      assert.deepEqual(await requestDeduplicator.executeIn(trx, operation, input), {
        replayed: true,
        result: { noteId: 1, body: null },
      })

      await membership().update({ role: 'guest' })
      const failure = await requestDeduplicator
        .executeIn(trx, operation, input)
        .catch((error) => error)
      assert.strictEqual(failure, denied)
      assert.isUndefined(denied.cause)
      const currentMember = await membership().first()
      assert.equal(currentMember.role, 'guest')
    })
    assert.deepEqual(await listReceipts(client), receipts)
    assert.equal(accessChecks, 3)
    assert.equal(replayChecks, 2)

    await client
      .from('memberships')
      .where({ user_id: input.actorId, scope_id: input.scopeId })
      .update({ role: 'owner' })
    assert.deepEqual(await requestDeduplicator.execute(client, operation, input), {
      replayed: true,
      result: fresh.result,
    })
    assert.equal(await countRows(client, 'notes'), 1)
  })

  test('both entry points require a valid replay policy before calling host code', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const input = makeOperationInput(1)
    const calls: string[] = []
    const callbacks = {
      name: 'notes.policy',
      authorizeAccess() {
        calls.push('access')
      },
      work() {
        calls.push('work')
        return 1
      },
    }
    await requestDeduplicator.execute(
      client,
      { ...callbacks, replayVisibility: 'covered-by-access' },
      input
    )
    const receipts = await listReceipts(client)
    calls.length = 0

    const invalidPolicies = [
      {},
      { replayVisibility: 'always' },
      { authorizeReplay: null, replayVisibility: 'covered-by-access' },
      { authorizeReplay: () => calls.push('replay'), replayVisibility: 'covered-by-access' },
    ]
    for (const policy of invalidPolicies) {
      const operation = { ...callbacks, ...policy } as Operation<
        typeof input.payload,
        undefined,
        number
      >
      for (const request of [input, makeOperationInput(2)]) {
        await assert.rejects(
          () => requestDeduplicator.execute(client, operation, request),
          InvalidArgumentsException
        )
        await client.transaction(async (trx) => {
          await assert.rejects(
            () => requestDeduplicator.executeIn(trx, operation, request),
            InvalidArgumentsException
          )
        })
      }
    }
    assert.deepEqual(calls, [])
    assert.deepEqual(await listReceipts(client), receipts)
  })

  test('invalid or oversized redactions roll back with their callback even when the owner commits', async ({
    assert,
  }) => {
    const { client } = await createDatabase()
    const input = makeOperationInput(1)
    let redaction: unknown
    const operation: Operation<typeof input.payload, undefined, string> = {
      name: 'notes.redaction-limit',
      authorizeAccess() {},
      async authorizeReplay({ trx, scopeId }) {
        await trx.table('notes').insert({ scope_id: scopeId, body: 'replay callback write' })
        return redaction as ReplayRedaction<string>
      },
      work: () => 'ok',
    }
    await requestDeduplicator.execute(client, operation, input)
    const receipts = await listReceipts(client)
    const invalidRedactions = [
      { value: false, error: InvalidArgumentsException },
      { value: null, error: InvalidArgumentsException },
      { value: { action: 'allow' }, error: InvalidArgumentsException },
      { value: { action: 'redact', result: undefined }, error: E_INVALID_COMMAND_RESULT },
      { value: { action: 'redact', result: 'éé' }, error: E_INVALID_COMMAND_RESULT },
    ]
    await client.transaction(async (trx) => {
      for (const { value, error } of invalidRedactions) {
        redaction = value
        await assert.rejects(
          () => requestDeduplicator.executeIn(trx, operation, input, { maxResultBytes: 5 }),
          error
        )
        assert.equal(await countRows(trx, 'notes'), 0)
      }
    })
    assert.deepEqual(await listReceipts(client), receipts)
  })

  test('an admitted replay uses the policy captured before access runs', async ({ assert }) => {
    const { client } = await createDatabase()
    const input = makeOperationInput(1)
    const denied = new Error('Lasting replay policy')
    const operation: Operation<typeof input.payload, undefined, null> = {
      name: 'notes.fixed-policy',
      authorizeAccess() {},
      authorizeReplay() {
        throw denied
      },
      work: () => null,
    }
    await requestDeduplicator.execute(client, operation, input)
    operation.authorizeAccess = () => {
      Object.assign(operation, {
        authorizeReplay: undefined,
        replayVisibility: 'covered-by-access',
      })
    }
    const failure = await requestDeduplicator
      .execute(client, operation, input)
      .catch((error) => error)
    assert.strictEqual(failure, denied)
  })
})
