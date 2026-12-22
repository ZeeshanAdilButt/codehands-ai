import type { Clock } from '@ap/ports'

/** Counts events per key inside a sliding window. In memory: per process, which is enough to slow guessing. */
export class RateLimiter {
  private hits = new Map<string, number[]>()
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
  }

  reset(key: string): void {
    this.hits.delete(key)
  }
}
