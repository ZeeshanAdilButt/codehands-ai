/**
 * Whether the worker's loop is alive, for its health address. A job can take minutes (a model call alone may take
 * two), so a loop that is inside a job is alive; otherwise it must have turned within the last minute.
 */
export function workerHealth(now: () => number = Date.now) {
  let last = now()
  let busy = false
  let since = 0
  return {
    async tick<T>(job: () => Promise<T>): Promise<T> {
      busy = true
      since = now()
      try {
        return await job()
      } finally {
        busy = false
        last = now()
      }
    },
    alive: () => busy || now() - last < 60_000,
    /** How long the pass in hand has been going, or null between passes. A hung job shows here; nothing stops it. */
    currentJobSeconds: () => (busy ? Math.round((now() - since) / 1000) : null),
    secondsSinceLastLoop: () => Math.round((now() - last) / 1000),
  }
}
