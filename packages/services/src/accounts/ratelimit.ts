import type { Clock } from '@ap/ports'

/** Counts events per key inside a sliding window. In memory: per process, which is enough to slow guessing. */
export class RateLimiter {
  private hits = new Map<string, number[]>()
  private sinceSweep = 0
  constructor(private max: number, private windowMs: number, private clock: Clock = { now: () => new Date() }) {}

  private live(key: string): number[] {
    const cut = this.clock.now().getTime() - this.windowMs
    const v = (this.hits.get(key) ?? []).filter((t) => t > cut)
    if (v.length) this.hits.set(key, v)
    else this.hits.delete(key)
    return v
  }

  blocked(key: string): boolean {
    return this.live(key).length >= this.max
  }

  hit(key: string): void {
    this.hits.set(key, [...this.live(key), this.clock.now().getTime()])
    // keys come from strangers (any email can be typed): old ones are dropped now and then, so the map stays small
    if (++this.sinceSweep >= 1000) {
      this.sinceSweep = 0
      for (const k of [...this.hits.keys()]) this.live(k)
    }
  }

  /** Gives back the newest hit of a key: for a try that was counted before it was checked and turned out fine. */
  undo(key: string): void {
    const v = this.live(key).slice(0, -1)
    if (v.length) this.hits.set(key, v)
    else this.hits.delete(key)
  }

  get size(): number {
    return this.hits.size
  }

  reset(key: string): void {
    this.hits.delete(key)
  }
}
