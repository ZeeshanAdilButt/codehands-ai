import { beater, instanceName } from './beats.ts'
import type { Platform } from './platform.ts'

export interface TimerOptions {
  scheduleMs?: number
  alertMs?: number
  noticeMs?: number
  mailMs?: number
  retentionMs?: number
  recoveryMs?: number
  waitMs?: number
  housekeepingMs?: number
}

/**
 * Every timer, with how long it may go without a completed pass, in seconds. The operator check judges this list, so a
 * timer is named here to be able to run at all.
 */
export const TIMER_LIMITS = { schedules: 180, alerts: 300, notices: 300, mail: 600, waits: 300, recovery: 300, retention: 2700, housekeeping: 50 * 3600 }
type TimerName = keyof typeof TIMER_LIMITS

/**
 * Everything that happens by the clock: due schedules, Gmail polling, alert rules, telling reviewers that a run
 * waits, ending waits whose time is up, picking up lost runs, and removing run data that is past the age an owner set. One process per installation runs these (the console, `ops api`, or `serve`); run workers are separate.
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
  const alive = (name: TimerName, detail?: Record<string, unknown>) => {
    if (stopped) return
    const task = beat(`timer:${name}`, detail)
    beats.add(task)
    void task.finally(() => beats.delete(task))
  }
  const every = (ms: number, name: TimerName, what: string, pass: (tenantId: string) => Promise<unknown>, workspaces = () => p.services.admin.activeTenants()) => {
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
  // a failed send is stored for the screens; it is also said here, or broken mail looks like a quiet day
  const checkAlerts = async (workspace: string) => {
    for (const alert of await p.quality.alerts.evaluate(workspace)) {
      for (const d of alert.delivery) {
        // the channel of an email is followed by its addresses, and a mail error may quote one
        if (!d.ok) p.log.warn('alert not delivered', { workspace, channel: d.channel.split(':')[0], error: d.error?.replace(/[^\s<>"']+@[^\s<>"']+/g, 'an address') })
      }
    }
  }
  const sendNotices = async (workspace: string) => {
    const { failed } = await p.reviewNotices.send(workspace)
    if (failed) p.log.warn('review notices not sent', { workspace, count: failed })
  }
  const schedules = p.quality.schedules.loop(o.scheduleMs ?? 15_000, (error) => p.log.error('schedules failed', { workspace: (error as { workspace?: string }).workspace, error }), () => alive('schedules'))
  const mail = p.startMailboxPolling(o.mailMs ?? 60_000, () => alive('mail'))
  const retention = every(o.retentionMs ?? 10 * 60_000, 'retention', 'retention purge', (t) => p.services.retention.runDue(t), () => p.services.admin.tenants())
  // once soon after the start too: a desktop app may not stay open until the first interval is over
  const firstPurge = setTimeout(retention.tick, Math.min(o.retentionMs ?? 30_000, 30_000))
  // one pass for the whole installation, once a day and once soon after the start
  const housekeeping = every(o.housekeepingMs ?? 24 * 3_600_000, 'housekeeping', 'housekeeping', () => p.services.housekeeping.run(), async () => [{ id: '*' }])
  const firstHousekeeping = setTimeout(housekeeping.tick, Math.min(o.housekeepingMs ?? 60_000, 60_000))
  const timers = [
    every(o.alertMs ?? 60_000, 'alerts', 'alert check', checkAlerts),
    every(o.noticeMs ?? 15_000, 'notices', 'review notices', sendNotices),
    every(o.waitMs ?? 5_000, 'waits', 'ending waits', async (t) => { await p.services.waits.expire(t); await p.services.ingress.startUntaken(t) }),
    every(o.recoveryMs ?? 60_000, 'recovery', 'lost run recovery', (t) => p.services.recovery.sweep(t)),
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
      await Promise.all(beats)
      // a clean stop leaves nothing to look stale
      for (const name of Object.keys(TIMER_LIMITS)) await p.heartbeats.remove(`timer:${name}`, instance).catch(() => undefined)
    },
  }
}
