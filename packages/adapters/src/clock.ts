import type { Clock } from '@ap/ports'

export const systemClock: Clock = { now: () => new Date() }

export class FixedClock implements Clock {
  constructor(public t: Date) {}
  now() {
    return this.t
  }
  advance(ms: number) {
    this.t = new Date(this.t.getTime() + ms)
  }
}
