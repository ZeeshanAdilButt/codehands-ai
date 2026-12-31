import { AsyncLocalStorageProviderSingleton } from '@langchain/core/singletons'

/**
 * The async context LangGraph asks for, as far as a browser can give it: right for the length of a call that does not
 * wait. The runtime puts a run's settings back for the moment a box pauses (packages/runtime/src/graph.ts), which is such a call.
 */
class ForOneCall {
  private now: unknown
  getStore = () => this.now
  run<T>(store: unknown, f: () => T): T {
    const before = this.now
    this.now = store
    try {
      return f()
    } finally {
      this.now = before
    }
  }
  enterWith(store: unknown): void {
    this.now = store
  }
}
AsyncLocalStorageProviderSingleton.initializeGlobalInstance(new ForOneCall() as any)

// Zod would try to compile its checks with `new Function`, which the page's security policy stops. This is its own setting for that.
;(globalThis as { __zod_globalConfig?: object }).__zod_globalConfig = { jitless: true }
