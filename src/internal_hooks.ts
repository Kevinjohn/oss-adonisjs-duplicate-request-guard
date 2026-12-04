import { AsyncLocalStorage } from 'node:async_hooks'

interface Hooks {
  onClosing?: () => void
  onUnwind?: () => void
}

type HookState = { kind: 'active'; hooks: Hooks } | { kind: 'disposed' }

interface HookScope extends Disposable {
  run<Result>(callback: () => Result): Result
}

/** Test seams available only to work started inside a live hook scope. */
export class InternalHooks {
  #state = new AsyncLocalStorage<{ current: HookState }>()

  /** Includes asynchronous descendants until the returned scope is disposed. */
  scope(hooks: Hooks): HookScope {
    const state: { current: HookState } = { current: { kind: 'active', hooks } }
    return {
      run: (callback) => this.#state.run(state, callback),
      [Symbol.dispose]() {
        state.current = { kind: 'disposed' }
      },
    }
  }

  #emit(event: keyof Hooks) {
    const state = this.#state.getStore()?.current
    if (state?.kind !== 'active') return
    state.hooks[event]?.()
  }

  /** Runs when an operation starts to complete or replay. */
  emitClosing() {
    this.#emit('onClosing')
  }

  /** Runs after an unwinding operation takes its list of children. */
  emitUnwind() {
    this.#emit('onUnwind')
  }
}

export const internalHooks = new InternalHooks()
