import { isDeepStrictEqual } from './small.ts'

/**
 * `AsyncLocalStorage` without an async context, which browsers do not have. It can hold one value for as long as it
 * lives, and that is all it is used for here: the server's routes are made once for each workspace (worker/requests.ts), so every
 * request that reaches one of them carries the same value. A second value would mean that one workspace could be shown
 * the data of another, so that is refused instead of guessed.
 */
export class AsyncLocalStorage<T> {
  private store: T | undefined
  private set = false

  run<R>(store: T, f: (...a: any[]) => R, ...a: any[]): R {
    if (this.set && !isDeepStrictEqual(this.store, store)) throw new Error('two different contexts in one place, which the browser version cannot keep apart')
    this.store = store
    this.set = true
    return f(...a)
  }
  getStore(): T | undefined {
    return this.store
  }
  enterWith(store: T): void {
    this.run(store, () => undefined)
  }
}
export default { AsyncLocalStorage }
