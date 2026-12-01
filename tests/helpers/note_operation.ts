import type { QueryClientContract } from '@adonisjs/lucid/types/database'
import type { Operation, OperationContext } from '../../index.ts'

export class DeniedException extends Error {
  constructor(readonly reason: string) {
    super(reason)
  }
}

type Payload = { body: string; at?: Date }
type Auth = { proofToken: string }
type Result = { noteId: number }

/** A demo operation that records every call so tests can see what ran. */
export function makeNoteOperation() {
  const calls = { access: 0, replay: 0, parse: 0, execute: 0, work: 0 }
  type Hook = (context: OperationContext<Payload>) => Promise<void> | void
  const hooks: { afterAccess?: Hook; afterReplay?: Hook; beforeWork?: Hook; afterWork?: Hook } = {}
  const readMembershipRole = async (trx: QueryClientContract, scopeId: string, actorId: string) => {
    const row = await trx.from('memberships').where({ scope_id: scopeId, user_id: actorId }).first()
    return row?.role
  }
  const operation = {
    name: 'notes.add',
    async authorizeAccess(context) {
      calls.access++
      if (!(await readMembershipRole(context.trx, context.scopeId, context.actorId))) {
        throw new DeniedException('access')
      }
      await hooks.afterAccess?.(context)
    },
    async authorizeReplay(context) {
      calls.replay++
      const { trx, scopeId, actorId } = context
      if ((await readMembershipRole(trx, scopeId, actorId)) !== 'owner')
        throw new DeniedException('replay')
      await hooks.afterReplay?.(context)
    },
    parseAuthorization(raw) {
      calls.parse++
      const token = (raw as { proofToken?: unknown } | null | undefined)?.proofToken
      if (typeof token !== 'string') throw new DeniedException('parse')
      return { proofToken: token }
    },
    async authorizeExecute({ trx, actorId }, { proofToken }) {
      calls.execute++
      const used = await trx
        .from('proofs')
        .where({ token: proofToken, user_id: actorId, used: false })
        .update({ used: true })
      if (Number(used) !== 1) throw new DeniedException('proof')
    },
    async work(context) {
      calls.work++
      await hooks.beforeWork?.(context)
      const [id] = await context.trx
        .table('notes')
        .insert({ scope_id: context.scopeId, body: context.payload.body })
      await hooks.afterWork?.(context)
      return { noteId: Number(id) }
    },
  } satisfies Operation<Payload, Auth, Result>
  return { operation, calls, hooks }
}
