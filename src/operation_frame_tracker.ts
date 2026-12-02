import { AsyncLocalStorage } from 'node:async_hooks'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import type { DriverConnection } from './connection_watcher.ts'
import {
  E_CONCURRENT_OPERATION,
  E_INVALID_OPERATION_FRAME_TRANSITION,
  E_UNAWAITED_NESTED_OPERATION,
} from './errors.ts'

type FrameStep =
  | 'admitting'
  | 'binding'
  | 'savepoint_open'
  | 'closing'
  | 'releasing'
  | 'savepoint_released'
  | 'unwinding_open'
  | 'unwinding_release_failed'
  | 'unwinding_released'
  | 'unwinding_rolled_back'

/** An abort preserves the savepoint step: a pending SQLite statement can still finish. */
type FramePhase = { kind: 'running' | 'aborted'; step: FrameStep } | { kind: 'released' }

const transitions = {
  bind: { admitting: 'binding' },
  openSavepoint: { binding: 'savepoint_open' },
  close: { savepoint_open: 'closing' },
  releaseSavepoint: { closing: 'releasing' },
  confirmRelease: { releasing: 'savepoint_released' },
  unwind: {
    savepoint_open: 'unwinding_open',
    closing: 'unwinding_open',
    releasing: 'unwinding_release_failed',
    savepoint_released: 'unwinding_released',
  },
  confirmRollback: {
    unwinding_open: 'unwinding_rolled_back',
    unwinding_release_failed: 'unwinding_rolled_back',
  },
} satisfies Record<string, Partial<Record<FrameStep, FrameStep>>>

/** A claimed operation and its place on the transaction's savepoint stack. */
export interface Frame {
  trx: TransactionClientContract
  phase: FramePhase
  /** Only active nested operations, so a parent can wait for them before rolling back. */
  children: Set<Frame>
  parent?: Frame
  /** The trx's driver connection, known from the operation's first checkpoint on. */
  connection?: DriverConnection
  /** This operation's run, settled before its parent may roll back. */
  run?: Promise<unknown>
  /** The promise a nested `executeIn` returned to its caller, observed once its parent reports it. */
  returned?: Promise<unknown>
}

/**
 * Tracks active operation frames per transaction and carries the current operation through its
 * authorisation callbacks and `work` via AsyncLocalStorage.
 */
export class OperationFrameTracker {
  #operationFrame = new AsyncLocalStorage<Frame>()
  /** Open operations per transaction, outermost first. */
  #openFramesByTransaction = new WeakMap<TransactionClientContract, Frame[]>()

  /**
   * Claims the transaction synchronously, before the first await. Savepoints on one connection are a
   * stack, so an operation may start only when none is open on this trx, or when the innermost open
   * operation is the caller itself (a nested call from its authorisation callbacks or `work`). Anything else (a
   * sibling, a call that lost its async context, a call from an operation that already returned) is
   * refused at once rather than queued, so it can neither corrupt the stack nor wait forever.
   */
  claim(trx: TransactionClientContract): Frame {
    const stack = this.#openFramesByTransaction.get(trx) ?? []
    const caller = this.#operationFrame.getStore()
    const innermost = stack.at(-1)
    if (innermost !== (caller?.trx === trx ? caller : undefined)) {
      throw new E_CONCURRENT_OPERATION()
    }
    // A child can start only while its parent's callbacks can use the open savepoint.
    if (
      innermost &&
      (innermost.phase.kind !== 'running' || innermost.phase.step !== 'savepoint_open')
    ) {
      throw new E_UNAWAITED_NESTED_OPERATION()
    }
    const frame: Frame = {
      trx,
      phase: { kind: 'running', step: 'admitting' },
      children: new Set(),
      parent: innermost,
    }
    innermost?.children.add(frame)
    stack.push(frame)
    this.#openFramesByTransaction.set(trx, stack)
    return frame
  }

  /**
   * Advances the savepoint step without reviving an operation an ancestor has aborted.
   * @throws {InvalidOperationFrameTransitionException} The frame cannot accept this event.
   */
  advance(frame: Frame, event: keyof typeof transitions) {
    const { phase } = frame
    if (phase.kind === 'released') throw new E_INVALID_OPERATION_FRAME_TRANSITION()
    const steps: Partial<Record<FrameStep, FrameStep>> = transitions[event]
    const step = steps[phase.step]
    if (!step) throw new E_INVALID_OPERATION_FRAME_TRANSITION()
    frame.phase = { kind: phase.kind, step }
    return step
  }

  /** Stops the operation at its next checkpoint and preserves its rollback responsibility. */
  abort(frame: Frame) {
    if (frame.phase.kind === 'running') frame.phase = { ...frame.phase, kind: 'aborted' }
  }

  /** Takes the frame off the stack once its run has settled. */
  release(frame: Frame) {
    // claim() created the stack, and entries are never deleted.
    const stack = this.#openFramesByTransaction.get(frame.trx) as Frame[]
    const index = stack.indexOf(frame)
    if (index !== -1) stack.splice(index, 1)
    frame.parent?.children.delete(frame)
    frame.parent = undefined
    frame.phase = { kind: 'released' }
  }

  run<T>(frame: Frame, callback: () => Promise<T>) {
    return this.#operationFrame.run(frame, callback)
  }

  isInnermost(frame: Frame) {
    return this.#openFramesByTransaction.get(frame.trx)?.at(-1) === frame
  }
}
