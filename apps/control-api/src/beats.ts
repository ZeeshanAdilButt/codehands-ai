import { hostname } from 'node:os'
import type { Platform } from './platform.ts'

/** How this process is named in heartbeats and in the queue's `locked_by`. */
export const instanceName = () => `${hostname()}:${process.pid}`

/**
 * Returns the function that records one beat. It never throws: a beat that cannot be written is said in the log, at most
 * once a minute, and the work goes on.
 */
export function beater(p: Platform, instance: string) {
  let complained = 0
  return async (name: string, detail?: Record<string, unknown>) => {
    try {
      await p.heartbeats.beat(name, instance, detail)
    } catch (error) {
      if (Date.now() - complained < 60_000) return
      complained = Date.now()
      p.log.warn('could not record a heartbeat', { name, error })
    }
  }
}

/**
 * A worker's beat, on its own interval and not in the job loop, so that a long job does not look like a dead worker.
 * It beats only while `healthy` says so.
 */
export function startWorkerHeartbeat(p: Platform, instance: string, healthy: () => boolean, everyMs = 15_000, detail: () => Record<string, unknown> = () => ({})) {
  const beat = beater(p, instance)
  let writing: Promise<unknown> = p.heartbeats.prune().catch(() => undefined)
  const tick = () => {
    if (healthy()) writing = beat('worker', detail())
  }
  tick()
  const timer = setInterval(tick, everyMs)
  return {
    stop: async () => {
      clearInterval(timer)
      await writing
      await p.heartbeats.remove('worker', instance).catch(() => undefined)
    },
  }
}
