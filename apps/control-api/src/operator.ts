import { statfs } from 'node:fs/promises'
import { HeartbeatService, type Heartbeat } from '@ap/services'
import type { DatabaseRoot } from '@ap/ports'
import type { Platform } from './platform.ts'

/**
 * Trouble the person who runs the installation has to know about, as opposed to the alerts a workspace sets up. The
 * same check runs in the API and in every worker, so each notices when the other has stopped; `operator_alerts` makes
 * each message go out once. Messages name no workspace, run or person. See docs/runbook.md.
 */

export interface Problem {
  key: string
  critical: boolean
  message: string
}

export interface Findings {
  problems: Problem[]
  /** Keys that could not be judged now. They are neither a problem nor cleared. */
  unknown: string[]
  /** A check itself failed, so "all is well" cannot be said. */
  failed: boolean
}

type Env = Record<string, string | undefined>

/** How long each timer may go without a completed pass, in seconds. */
const TIMERS = { schedules: 180, alerts: 300, notices: 300, mail: 600, recovery: 300, retention: 2700 }
const WORKER_STALE = 120
/** Under this uptime nothing is judged missing or stale: the other processes may only just have started. */
const SETTLE = 120
const RECENT = `interval '15 minutes'`

/** The age of the freshest beat of a name. A redeploy leaves rows under old host names, so one stale row says nothing. */
export const freshest = (beats: Heartbeat[], name: string) => Math.min(...beats.filter((b) => b.name === name).map((b) => b.age), Infinity)

/** Seconds the oldest job that could run now has been waiting, or 0. */
export async function oldestWaiting(root: DatabaseRoot): Promise<number> {
  const r = await root.query<{ s: string | null }>(`select extract(epoch from now() - min(run_at)) as s from queue_messages where queue = 'runs' and status = 'ready' and run_at <= now()`)
  return Number(r[0]?.s ?? 0)
}

/** Model calls of live runs in the last 15 minutes. */
export async function recentModelCalls(root: DatabaseRoot) {
  const rows = await root.query(
    `select coalesce(e.data->>'name', '') as model, (e.data ? 'error') as error, count(*)::int as calls,
            count(*) filter (where e.data->'output'->>'fallbackReason' is not null)::int as fallbacks
       from events e join runs r on r.id = e.run_id
      where e.type = 'call.model' and e.ts > now() - ${RECENT} and r.mode = 'live' and coalesce(e.data->>'replayed', 'false') <> 'true'
      group by 1, 2 order by 1, 2`,
  )
  return rows.map((r) => ({ model: r.model as string, error: r.error as boolean, calls: r.calls as number, fallbacks: r.fallbacks as number }))
}

/** Live runs that ended in the last 15 minutes, by how they ended. */
export async function recentRuns(root: DatabaseRoot) {
  const rows = await root.query(`select status, count(*)::int as n from runs where mode = 'live' and finished_at is not null and finished_at > now() - ${RECENT} group by 1`)
  return Object.fromEntries(rows.map((r) => [r.status as string, r.n as number])) as Record<string, number>
}

const within = <T>(work: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout
  return Promise.race([work, new Promise<T>((_, reject) => (timer = setTimeout(() => reject(new Error('timed out')), ms)))]).finally(() => clearTimeout(timer))
}

const DATABASE_DOWN: Problem = { key: 'database', critical: true, message: 'the database does not answer' }

export async function findProblems(o: { root: DatabaseRoot; env: Env; uptimeMs: number }): Promise<Findings> {
  const { root, env } = o
  const up = o.uptimeMs / 1000
  const out: Findings = { problems: [], unknown: [], failed: false }
  const bad = (key: string, message: string, critical = false) => out.problems.push({ key, critical, message })

  try {
    await within(root.query('select 1'), 5000)
  } catch {
    return { problems: [DATABASE_DOWN], unknown: [], failed: true }
  }

  const check = async (keys: string[], run: () => Promise<void>) => {
    try {
      await within(run(), 10_000)
    } catch {
      out.unknown.push(...keys)
      out.failed = true
    }
  }

  const timerKeys = Object.keys(TIMERS).map((n) => `timer:${n}`)
  await check(['worker_down', ...timerKeys, 'backup_old'], async () => {
    const beats = await new HeartbeatService(root).ages()
    /** A thing that beats: fine while fresh. Missing counts once this process has watched for long enough. */
    const judge = (key: string, name: string, limit: number, missingAfter: number, message: string, critical: boolean) => {
      const age = freshest(beats, name)
      if (age <= limit) return
      if (up < (age === Infinity ? missingAfter : SETTLE)) out.unknown.push(key)
      else bad(key, message, critical)
    }
    judge('worker_down', 'worker', WORKER_STALE, SETTLE, 'no worker is running: runs stay queued', true)
    for (const [n, limit] of Object.entries(TIMERS)) judge(`timer:${n}`, `timer:${n}`, limit, Math.max(limit, SETTLE), `the ${n} timer has not completed a pass for over ${limit / 60} minutes`, true)
    const hours = Number(env.AP_BACKUP_MAX_AGE_HOURS)
    if (hours > 0) judge('backup_old', 'backup', hours * 3600, 600, `the last good backup is older than ${hours} hours, or there is none`, false)
  })

  await check(['queue_stuck'], async () => {
    if ((await oldestWaiting(root)) <= 600) return
    // a workspace at its limit of long runs keeps older jobs waiting, and that is healthy
    const busy = await root.query(`select 1 from queue_messages where queue = 'runs' and status = 'active' and locked_at > now() - interval '2 minutes' limit 1`)
    if (!busy.length) bad('queue_stuck', 'jobs have waited for over 10 minutes and no worker is working on any', true)
  })

  await check(['runs_failing'], async () => {
    const n = await recentRuns(root)
    const ended = Object.values(n).reduce((a, b) => a + b, 0)
    if (ended >= 5 && (n.failed ?? 0) * 2 >= ended) bad('runs_failing', `${n.failed} of ${ended} runs failed in the last 15 minutes`)
  })

  await check(['model_errors'], async () => {
    const calls = await recentModelCalls(root)
    const all = calls.reduce((a, c) => a + c.calls, 0)
    const errors = calls.filter((c) => c.error).reduce((a, c) => a + c.calls, 0)
    if (errors >= 5 || (errors >= 3 && errors === all)) bad('model_errors', `${errors} model calls failed in the last 15 minutes`)
  })

  const dir = env.AP_FILES_DIR
  if (dir) {
    await check(['disk_low'], async () => {
      const s = await statfs(dir)
      if (s.blocks && s.bavail / s.blocks < 0.1) bad('disk_low', 'less than 10 percent of the disk is free')
    })
  }
  return out
}

const AGAIN = `interval '6 hours'`
const DOWN_PAUSE = 30 * 60_000
/** With the database down, `operator_alerts` cannot be used: each process keeps its own pause. */
const saidDown = new WeakMap<Platform, number>()

/** An error as it may be logged: never with the address of a webhook or of the outside check in it. */
function without(secrets: (string | undefined)[], e: unknown): string {
  let s = String((e as Error)?.message ?? e)
  for (const secret of secrets) {
    if (!secret) continue
    const parts = URL.canParse(secret) ? [secret, new URL(secret).pathname, new URL(secret).host] : [secret]
    for (const part of parts) if (part.length > 1) s = s.split(part).join('the address')
  }
  return s.slice(0, 300)
}

export interface CheckOptions {
  uptimeMs: number
  env?: Env
  /** Call AP_HEARTBEAT_URL when nothing critical is open. Only the API does, so a dead API is noticed from outside. */
  ping?: boolean
}

export async function runOperatorCheck(p: Platform, o: CheckOptions): Promise<Findings> {
  const env = o.env ?? process.env
  const setting = async (name: string) => (await p.vault.get(name).catch(() => undefined)) || env[name] || undefined
  const webhook = await setting('AP_OPERATOR_SLACK_WEBHOOK')
  const emails = ((await setting('AP_OPERATOR_EMAIL')) ?? '').split(',').map((x) => x.trim()).filter(Boolean)
  const heartbeatUrl = await setting('AP_HEARTBEAT_URL')

  /** False only when there were channels and every one of them failed. */
  const send = async (what: string): Promise<boolean> => {
    const text = `Code Hands AI at ${p.publicUrl}: ${what}. See docs/runbook.md.`
    let tried = 0
    let sent = 0
    const attempt = async (channel: string, call: () => Promise<void>) => {
      tried++
      try {
        await within(call(), 15_000)
        sent++
      } catch (e) {
        p.log.error('operator alert not sent', { channel, error: without([webhook, ...emails], e) })
      }
    }
    if (webhook) {
      await attempt('slack', async () => {
        const r = await p.outHttp.request({ method: 'POST', url: webhook, body: { text } })
        if (r.status >= 300) throw new Error(`Slack answered ${r.status}`)
      })
    }
    for (const to of emails) {
      await attempt('email', async () => {
        if (!p.mailer.configured) throw new Error('no mail server is set up (SMTP_URL)')
        await p.mailer.send({ to, subject: 'Code Hands AI needs attention', text })
      })
    }
    return !tried || sent > 0
  }

  const found = await findProblems({ root: p.root, env, uptimeMs: o.uptimeMs })
  const open = found.problems

  if (open.some((x) => x.key === 'database')) {
    if (Date.now() - (saidDown.get(p) ?? 0) >= DOWN_PAUSE) {
      p.log.error('operator problem', { problem: 'database', error: DATABASE_DOWN.message })
      if (await send(DATABASE_DOWN.message)) saidDown.set(p, Date.now())
    }
    return found
  }

  for (const problem of open) {
    // claimed before it is sent, so two processes on one database send one message
    const claimed = await p.root.query(
      `insert into operator_alerts (key, message) values ($1,$2)
       on conflict (key) do update set last_sent_at = now(), message = excluded.message
       where operator_alerts.last_sent_at < now() - ${AGAIN} returning key`,
      [problem.key, problem.message],
    )
    if (!claimed.length) continue
    p.log.error('operator problem', { problem: problem.key, error: problem.message })
    if (!(await send(problem.message))) await p.root.query(`update operator_alerts set last_sent_at = now() - ${AGAIN} where key = $1`, [problem.key])
  }

  // a process that has only just started sees too little to say that something is over
  if (o.uptimeMs >= 600_000) {
    const keep = [...open.map((x) => x.key), ...found.unknown]
    const gone = await p.root.query<{ message: string }>(`delete from operator_alerts where not (key = any($1::text[])) returning message`, [keep])
    for (const g of gone) await send(`Recovered: ${g.message}`)
  }

  if (o.ping && heartbeatUrl && !found.failed && !open.some((x) => x.critical)) {
    try {
      const r = await within(p.outHttp.request({ method: 'GET', url: heartbeatUrl }), 15_000)
      if (r.status >= 300) throw new Error(`the outside check answered ${r.status}`)
    } catch (e) {
      p.log.warn('could not reach the outside check', { error: without([heartbeatUrl], e) })
    }
  }
  return found
}

/** What `ops status` prints: enough to see trouble on a server that has no monitoring system. It needs the database only. */
export async function statusReport(root: DatabaseRoot, env: Env = process.env): Promise<{ text: string; critical: boolean }> {
  const found = await findProblems({ root, env, uptimeMs: Infinity })
  const critical = found.failed || found.problems.some((x) => x.critical)
  const out = [found.problems.length ? 'PROBLEMS' : 'No problem found.', ...found.problems.map((x) => `  ${x.critical ? 'critical' : 'warning '}  ${x.message}`)]
  if (found.unknown.length || found.failed) out.push(`Some checks could not be made: ${found.unknown.join(', ') || 'the database did not answer'}`)
  if (found.problems.some((x) => x.key === 'database')) return { text: out.join('\n'), critical }
  const queue = await root.query(`select status, count(*)::int as n from queue_messages where queue = 'runs' and status in ('ready','active','failed') group by status order by status`)
  out.push('', `Run jobs: ${queue.map((q) => `${q.n} ${q.status}`).join(', ') || 'none'}; oldest waiting ${Math.round(await oldestWaiting(root))} s`)
  out.push('', 'Heartbeats (seconds ago)')
  for (const b of await new HeartbeatService(root).ages()) out.push(`  ${b.name.padEnd(16)} ${b.instance.padEnd(24)} ${Math.round(b.age)}`)
  const told = await root.query(`select message, since from operator_alerts order by since`)
  if (told.length) out.push('', 'Told to the operator and still open', ...told.map((a) => `  ${new Date(a.since).toISOString()}  ${a.message}`))
  const failed = await root.query<{ n: number }>(`select count(*)::int as n from runs where mode = 'live' and status = 'failed' and finished_at > now() - interval '1 hour'`)
  out.push('', `Live runs that failed in the last hour: ${failed[0].n}`)
  return { text: out.join('\n'), critical }
}

/**
 * Runs the check every minute, for `ops api` and `ops worker`. Not part of `startTimers`: the desktop app has no worker
 * to watch. A check still running is not started again.
 */
export function startOperatorWatch(p: Platform, o: { ping?: boolean; everyMs?: number; env?: Env } = {}) {
  const env = o.env ?? process.env
  const started = Date.now()
  if (!env.AP_OPERATOR_SLACK_WEBHOOK && !env.AP_OPERATOR_EMAIL && !env.AP_HEARTBEAT_URL) {
    p.log.warn('nobody is told when something stops: set AP_OPERATOR_SLACK_WEBHOOK, AP_OPERATOR_EMAIL or AP_HEARTBEAT_URL')
  }
  let running: Promise<unknown> | undefined
  const timer = setInterval(() => {
    running ??= runOperatorCheck(p, { uptimeMs: Date.now() - started, env, ping: o.ping })
      .catch((error) => p.log.error('operator check failed', { error }))
      .finally(() => (running = undefined))
  }, o.everyMs ?? 60_000)
  return {
    stop: async () => {
      clearInterval(timer)
      await running
    },
  }
}
