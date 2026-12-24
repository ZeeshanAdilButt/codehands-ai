import type { Platform } from './platform.ts'

export interface TimerOptions {
  scheduleMs?: number
  alertMs?: number
  noticeMs?: number
  mailMs?: number
  retentionMs?: number
  recoveryMs?: number
  housekeepingMs?: number
}

/**
 * Everything that happens by the clock: due schedules, Gmail polling, alert rules, telling reviewers that a run
 * waits, picking up lost runs, and removing run data that is past the age an owner set. One process per installation runs these (the console, `ops api`, or `serve`); run workers are separate.
 * A failed pass is logged and tried again on the next tick.
 */
export function startTimers(p: Platform, o: TimerOptions = {}): { stop: () => Promise<void> } {
  let stopped = false
  const running = new Set<Promise<void>>()
  const every = (ms: number, what: string, pass: (tenantId: string) => Promise<unknown>, workspaces = () => p.services.admin.activeTenants()) => {
    let busy = false
    const tick = () => {
      if (busy || stopped) return
      busy = true
      const task = (async () => {
        try {
          for (const t of await workspaces()) {
            if (stopped) break
            await pass(t.id).catch((error) => p.log.error(`${what} failed`, { workspace: t.id, error }))
          }
        } catch (error) {
          p.log.error(`${what} failed`, { error })
        } finally {
          busy = false
        }
      })()
      running.add(task)
      void task.finally(() => running.delete(task))
    }
    return { tick, timer: setInterval(tick, ms) }
  }
  const schedules = p.quality.schedules.loop(o.scheduleMs ?? 15_000, (error) => p.log.error('schedules failed', { workspace: (error as { workspace?: string }).workspace, error }))
  const mail = p.startMailboxPolling(o.mailMs ?? 60_000)
  const retention = every(o.retentionMs ?? 10 * 60_000, 'retention purge', (t) => p.services.retention.runDue(t), () => p.services.admin.tenants())
  // once soon after the start too: a desktop app may not stay open until the first interval is over
  const firstPurge = setTimeout(retention.tick, Math.min(o.retentionMs ?? 30_000, 30_000))
  // one pass for the whole installation, once a day and once soon after the start
  const housekeeping = every(o.housekeepingMs ?? 24 * 3_600_000, 'housekeeping', () => p.services.housekeeping.run(), async () => [{ id: '*' }])
  const firstHousekeeping = setTimeout(housekeeping.tick, Math.min(o.housekeepingMs ?? 60_000, 60_000))
  const timers = [
    every(o.alertMs ?? 60_000, 'alert check', (t) => p.quality.alerts.evaluate(t)),
    every(o.noticeMs ?? 15_000, 'review notices', (t) => p.reviewNotices.send(t)),
    every(o.recoveryMs ?? 60_000, 'lost run recovery', (t) => p.services.recovery.sweep(t)),
    retention,
    housekeeping,
  ]
  return {
    stop: async () => {
      stopped = true
      clearTimeout(firstPurge)
      clearTimeout(firstHousekeeping)
      for (const t of timers) clearInterval(t.timer)
      mail.stop()
      await schedules.stop()
      await Promise.all(running)
    },
  }
}
