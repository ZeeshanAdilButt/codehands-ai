import { beater, instanceName } from './beats.ts'
import type { Platform } from './platform.ts'

export interface TimerOptions {
  scheduleMs?: number
  alertMs?: number
  noticeMs?: number
  mailMs?: number
  retentionMs?: number
}

/**
 * Everything that happens by the clock: due schedules, Gmail polling, alert rules, telling reviewers that a run
 * waits, and removing run data that is past the age an owner set. One process per installation runs these (the console, `ops api`, or `serve`); run workers are separate.
 * A failed pass is logged and tried again on the next tick.
 */
export function startTimers(p: Platform, o: TimerOptions = {}): { stop: () => Promise<void> } {
  let stopped = false
  const running = new Set<Promise<void>>()
  // a timer beats when a pass has completed, never when it starts, so a pass that hangs shows up
  const instance = instanceName()
  const beat = beater(p, instance)
  void p.heartbeats.prune().catch(() => undefined)
  const beats = new Set<Promise<void>>()
  const alive = (name: string, detail?: Record<string, unknown>) => {
    if (stopped) return
    const task = beat(`timer:${name}`, detail)
    beats.add(task)
    void task.finally(() => beats.delete(task))
  }
  const every = (ms: number, name: string, what: string, pass: (tenantId: string) => Promise<unknown>, workspaces = () => p.services.admin.activeTenants()) => {
    let busy = false
    const tick = () => {
      if (busy || stopped) return
      busy = true
      const task = (async () => {
        try {
          let failures = 0
          for (const t of await workspaces()) {
            if (stopped) return
            await pass(t.id).catch((error) => {
              failures++
              p.log.error(`${what} failed`, { workspace: t.id, error })
            })
          }
          alive(name, { failures })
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
  const schedules = p.quality.schedules.loop(o.scheduleMs ?? 15_000, (error) => p.log.error('schedules failed', { workspace: (error as { workspace?: string }).workspace, error }), () => alive('schedules'))
  const mail = p.startMailboxPolling(o.mailMs ?? 60_000, () => alive('mail'))
  const retention = every(o.retentionMs ?? 10 * 60_000, 'retention', 'retention purge', (t) => p.services.retention.runDue(t), () => p.services.admin.tenants())
  // once soon after the start too: a desktop app may not stay open until the first interval is over
  const firstPurge = setTimeout(retention.tick, Math.min(o.retentionMs ?? 30_000, 30_000))
  const timers = [
    every(o.alertMs ?? 60_000, 'alerts', 'alert check', (t) => p.quality.alerts.evaluate(t)),
    every(o.noticeMs ?? 15_000, 'notices', 'review notices', (t) => p.reviewNotices.send(t)),
    retention,
  ]
  return {
    stop: async () => {
      stopped = true
      clearTimeout(firstPurge)
      for (const t of timers) clearInterval(t.timer)
      mail.stop()
      await schedules.stop()
      await Promise.all(running)
      await Promise.all(beats)
      // a clean stop leaves nothing to look stale
      for (const name of ['schedules', 'mail', 'alerts', 'notices', 'retention']) await p.heartbeats.remove(`timer:${name}`, instance).catch(() => undefined)
    },
  }
}
