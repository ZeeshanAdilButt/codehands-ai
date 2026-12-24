/**
 * Whether the worker's loop is alive, for its health address. A job can take minutes (a model call alone may take
 * two), so a loop that is inside a job is alive; otherwise it must have turned within the last minute.
 */
export function workerHealth(now: () => number = Date.now) {
  let last = now()
  // when each pass in hand began: a worker does several at a time
  const since = new Set<{ at: number }>()
  return {
    async tick<T>(job: () => Promise<T>): Promise<T> {
      const pass = { at: now() }
      since.add(pass)
      try {
        return await job()
      } finally {
        since.delete(pass)
        last = now()
      }
    },
    alive: () => since.size > 0 || now() - last < 60_000,
    /** How long the oldest pass in hand has been going, or null between passes. A hung job shows here; nothing stops it. */
    currentJobSeconds: () => (since.size ? Math.round((now() - Math.min(...[...since].map((p) => p.at))) / 1000) : null),
    secondsSinceLastLoop: () => Math.round((now() - last) / 1000),
  }
}
