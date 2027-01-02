import { NotFoundError, newId } from '@ap/core'
import type { Clock, DatabaseRoot } from '@ap/ports'
import { assertTimeZone, nextCron, parseCron } from './cron.ts'
import { QualityError, iso } from './util.ts'

export type MissedPolicy = 'skip' | 'run_one' | 'catch_up'

export interface ScheduleInput {
  workflow: string
  name: string
  /** Five-field cron, or leave out and give `intervalSeconds`. */
  cron?: string
  intervalSeconds?: number
  timezone?: string
  input?: unknown
  customer?: string
  missedPolicy?: MissedPolicy
  maxCatchUp?: number
  by?: string
}

/** What the scheduler needs from the ingress service: start a run through the queue with a dedupe key. */
export interface RunStarter {
  api(tenantId: string, workflow: string, body: unknown, o?: { requestId?: string; customer?: string; label?: string; kind?: string }): Promise<{ runId: string; deduped: boolean }>
}

export function nextFire(s: Record<string, any>, after: Date): Date {
  if (s.kind === 'interval') {
    const step = (s.interval_seconds as number) * 1000
    const a = new Date(s.anchor).getTime()
    // always on the grid anchor + n * step, so a late tick never shifts later runs
    const n = Math.floor((after.getTime() - a) / step) + 1
    return new Date(a + Math.max(n, 1) * step)
  }
  const n = nextCron(s.cron as string, after, s.timezone)
  if (!n) throw new QualityError(400, `cron "${s.cron}" never fires`)
  return n
}

/**
 * Cron and interval triggers per workflow. `tick` finds schedules that are due, starts a run for each fire through the
 * run queue (the dedupe key is schedule id plus fire time, so two workers ticking at once or a repeated tick start one run),
 * and moves the schedule on. If the platform was down, the missed-run policy decides: `skip` (only a fire that is on time
 * runs), `run_one` (one run for the whole backlog) or `catch_up` (one per missed fire, newest `maxCatchUp`).
 * A paused schedule never fires; resuming starts from now, with no backlog.
 */
export class ScheduleService {
  constructor(private root: DatabaseRoot, private starter: RunStarter, private clock: Clock = { now: () => new Date() }, private o: { graceMs?: number } = {}) {}

  private validate(s: Pick<ScheduleInput, 'cron' | 'intervalSeconds' | 'timezone'>): 'cron' | 'interval' {
    assertTimeZone(s.timezone ?? 'UTC')
    if (s.cron && s.intervalSeconds) throw new QualityError(400, 'give either cron or intervalSeconds, not both')
    if (s.cron) {
      parseCron(s.cron)
      return 'cron'
    }
    if (s.intervalSeconds) {
      if (!Number.isInteger(s.intervalSeconds) || s.intervalSeconds < 10) throw new QualityError(400, 'intervalSeconds must be a whole number of at least 10')
      return 'interval'
    }
    throw new QualityError(400, 'a schedule needs a cron expression or intervalSeconds')
  }

  async create(tenantId: string, s: ScheduleInput): Promise<{ id: string; nextRunAt: string }> {
    const kind = this.validate(s)
    const id = newId('sch')
    const now = this.clock.now()
    const row = { kind, cron: s.cron ?? null, interval_seconds: s.intervalSeconds ?? null, timezone: s.timezone ?? 'UTC', anchor: now }
    const next = nextFire(row, now)
    await this.root.forTenant(tenantId).transaction(async (tx) => {
      if (!(await tx.query('select 1 as x from bundle_labels where workflow = $1 limit 1 for share', [s.workflow])).length) throw new NotFoundError(`workflow ${s.workflow} has no deployment`)
      await tx.query(
        `insert into schedules (tenant_id, id, workflow, name, kind, cron, interval_seconds, timezone, input, customer, missed_policy, max_catch_up, anchor, next_run_at, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15)`,
        [tenantId, id, s.workflow, s.name, kind, row.cron, row.interval_seconds, row.timezone, JSON.stringify(s.input ?? null), s.customer ?? null, s.missedPolicy ?? 'run_one', s.maxCatchUp ?? 10, now.toISOString(), next.toISOString(), s.by ?? null],
      )
    })
    return { id, nextRunAt: next.toISOString() }
  }

  private view(r: any) {
    return {
      id: r.id as string, workflow: r.workflow as string, name: r.name as string, kind: r.kind as string, cron: r.cron as string | null, intervalSeconds: r.interval_seconds as number | null,
      timezone: r.timezone as string, input: r.input, customer: r.customer as string | null, missedPolicy: r.missed_policy as MissedPolicy, maxCatchUp: r.max_catch_up as number,
      paused: r.paused as boolean, nextRunAt: iso(r.next_run_at), lastRunAt: iso(r.last_run_at),
    }
  }

  async list(tenantId: string, workflow?: string) {
    const rows = await this.root.forTenant(tenantId).query('select * from schedules where ($1::text is null or workflow = $1) order by created_at', [workflow ?? null])
    return rows.map((r) => this.view(r))
  }

  async get(tenantId: string, id: string) {
    const db = this.root.forTenant(tenantId)
    const r = (await db.query('select * from schedules where id = $1', [id]))[0]
    if (!r) throw new NotFoundError(`schedule ${id} not found`)
    const fires = await db.query('select scheduled_for, status, run_id, deduped, note, at from schedule_fires where schedule_id = $1 order by scheduled_for desc, at desc limit 50', [id])
    return { ...this.view(r), fires: fires.map((f) => ({ scheduledFor: iso(f.scheduled_for), status: f.status as string, runId: f.run_id as string | null, deduped: f.deduped as boolean, note: f.note as string | null, at: iso(f.at) })) }
  }

  async update(tenantId: string, id: string, patch: Partial<Pick<ScheduleInput, 'cron' | 'intervalSeconds' | 'timezone' | 'input' | 'customer' | 'missedPolicy' | 'maxCatchUp' | 'name'>>): Promise<void> {
    const db = this.root.forTenant(tenantId)
    const cur = (await db.query('select * from schedules where id = $1', [id]))[0]
    if (!cur) throw new NotFoundError(`schedule ${id} not found`)
    const timing = patch.cron !== undefined || patch.intervalSeconds !== undefined || patch.timezone !== undefined
    const merged = {
      cron: patch.cron !== undefined ? patch.cron : patch.intervalSeconds !== undefined ? undefined : cur.cron ?? undefined,
      intervalSeconds: patch.intervalSeconds !== undefined ? patch.intervalSeconds : patch.cron !== undefined ? undefined : cur.interval_seconds ?? undefined,
      timezone: patch.timezone ?? cur.timezone,
    }
    const kind = this.validate(merged)
    const now = this.clock.now()
    const next = timing ? nextFire({ kind, cron: merged.cron, interval_seconds: merged.intervalSeconds, timezone: merged.timezone, anchor: now }, now) : undefined
    await db.query(
      `update schedules set name = $2, kind = $3, cron = $4, interval_seconds = $5, timezone = $6, input = $7::jsonb, customer = $8, missed_policy = $9, max_catch_up = $10,
         anchor = case when $11::timestamptz is null then anchor else $12 end, next_run_at = coalesce($11::timestamptz, next_run_at) where id = $1`,
      [id, patch.name ?? cur.name, kind, merged.cron ?? null, merged.intervalSeconds ?? null, merged.timezone, JSON.stringify(patch.input !== undefined ? patch.input : cur.input), patch.customer !== undefined ? patch.customer : cur.customer, patch.missedPolicy ?? cur.missed_policy, patch.maxCatchUp ?? cur.max_catch_up, next?.toISOString() ?? null, now.toISOString()],
    )
  }

  async setPaused(tenantId: string, id: string, paused: boolean): Promise<{ nextRunAt: string | null }> {
    const db = this.root.forTenant(tenantId)
    const cur = (await db.query('select * from schedules where id = $1', [id]))[0]
    if (!cur) throw new NotFoundError(`schedule ${id} not found`)
    if (paused) {
      await db.query('update schedules set paused = true where id = $1', [id])
      return { nextRunAt: iso(cur.next_run_at) }
    }
    const next = nextFire(cur, this.clock.now())
    await db.query('update schedules set paused = false, next_run_at = $2 where id = $1', [id, next.toISOString()])
    return { nextRunAt: next.toISOString() }
  }

  async remove(tenantId: string, id: string): Promise<void> {
    const db = this.root.forTenant(tenantId)
    await db.query('delete from schedule_fires where schedule_id = $1', [id])
    if (!(await db.query('delete from schedules where id = $1 returning id', [id])).length) throw new NotFoundError(`schedule ${id} not found`)
  }

  /** The next few fire times of an expression, for the form that creates a schedule. */
  preview(o: { cron?: string; intervalSeconds?: number; timezone?: string; count?: number }): string[] {
    const kind = this.validate(o)
    const now = this.clock.now()
    const row = { kind, cron: o.cron, interval_seconds: o.intervalSeconds, timezone: o.timezone ?? 'UTC', anchor: now }
    const out: string[] = []
    let t = now
    for (let i = 0; i < Math.min(o.count ?? 5, 50); i++) {
      t = nextFire(row, t)
      out.push(t.toISOString())
    }
    return out
  }

  /**
   * Start every fire that is due. Safe to call from many workers and to call twice. A schedule that fails is recorded on
   * that schedule and the others still run; `onError` is told, and without it the first failure is thrown at the end.
   * A suspended workspace starts nothing: its schedules move on, so there is no backlog when it is active again.
   */
  async tick(o: { tenantId?: string; onError?: (e: unknown) => void } = {}): Promise<{ fired: number; skipped: number; deduped: number }> {
    const now = this.clock.now()
    const due = await this.root.query(
      `select s.*, t.status as workspace_status from schedules s join tenants t on t.id = s.tenant_id
       where not s.paused and s.next_run_at <= $1 and ($2::text is null or s.tenant_id = $2) order by s.next_run_at`,
      [now.toISOString(), o.tenantId ?? null],
    )
    const total = { fired: 0, skipped: 0, deduped: 0 }
    let first: unknown
    // whoever logs a failure needs to know whose schedule it was
    const tell = (e: unknown, s: any) => {
      const err = Object.assign(e as Error, { workspace: s.tenant_id as string, schedule: s.id as string })
      if (o.onError) o.onError(err)
      else first ??= err
    }
    for (const s of due) {
      try {
        if (s.workspace_status === 'suspended') {
          await this.root.forTenant(s.tenant_id).query('update schedules set next_run_at = $2 where id = $1', [s.id, nextFire(s, now).toISOString()])
          continue
        }
        const r = await this.fireDue(s, now)
        total.fired += r.fired
        total.skipped += r.skipped
        total.deduped += r.deduped
        for (const e of r.errors) tell(e, s)
      } catch (e) {
        tell(e, s)
        await this.recordFailure(s, now, e).catch((again) => tell(again, s))
      }
    }
    if (first) throw first
    return total
  }

  /** A schedule that could not even be worked out: noted on it, and tried again in an hour, not on every tick. */
  private async recordFailure(s: any, now: Date, e: unknown) {
    const db = this.root.forTenant(s.tenant_id)
    await db.query(`insert into schedule_fires (tenant_id, id, schedule_id, scheduled_for, status, note) values ($1,$2,$3,$4,'failed',$5)`, [s.tenant_id, newId('fire'), s.id, new Date(s.next_run_at).toISOString(), String((e as Error).message)])
    await db.query('update schedules set next_run_at = $2 where id = $1', [s.id, new Date(now.getTime() + 3600_000).toISOString()])
  }

  private async fireDue(s: any, now: Date) {
    const tenantId = s.tenant_id as string
    const db = this.root.forTenant(tenantId)
    const grace = this.o.graceMs ?? 120_000
    const policy = s.missed_policy as MissedPolicy
    // after a long outage there can be millions of missed times: only the newest are kept, the rest are counted
    const keep = (policy === 'catch_up' ? Math.max(1, s.max_catch_up) : policy === 'run_one' ? 1 : 0) + SKIPPED_LISTED
    const times: Date[] = []
    let dropped = 0
    let t = new Date(s.next_run_at)
    const first = t
    while (t <= now) {
      times.push(t)
      if (times.length > keep && now.getTime() - times[0].getTime() > grace) {
        times.shift()
        dropped++
      }
      t = nextFire(s, t)
      // a long walk lets the rest of the process work in between
      if ((dropped + times.length) % 500 === 0) await new Promise((r) => setImmediate(r))
    }
    const onTime = times.filter((x) => now.getTime() - x.getTime() <= grace)
    const missed = times.filter((x) => now.getTime() - x.getTime() > grace)
    let fire: Date[]
    let skip: Date[]
    if (policy === 'catch_up') {
      fire = times.slice(-Math.max(1, s.max_catch_up))
      skip = times.slice(0, Math.max(0, times.length - fire.length))
    } else if (policy === 'run_one') {
      fire = times.slice(-1)
      skip = times.slice(0, -1)
    } else {
      fire = onTime
      skip = missed
    }
    let fired = 0
    let deduped = 0
    const errors: unknown[] = []
    // the first time that could not be started, and the last one that was
    let failedAt: Date | undefined
    let startedAt: Date | undefined
    for (const at of fire) {
      let r: { runId: string; deduped: boolean }
      try {
        r = await this.starter.api(tenantId, s.workflow, s.input ?? {}, { requestId: `sched:${s.id}:${at.toISOString()}`, customer: s.customer ?? undefined, kind: 'schedule' })
      } catch (e) {
        errors.push(e)
        failedAt ??= at
        // a retry on the next tick fails again for the same time: say so once
        const told = await db.query(`select 1 from schedule_fires where schedule_id = $1 and scheduled_for = $2 and status = 'failed' limit 1`, [s.id, at.toISOString()])
        if (!told.length) await db.query(`insert into schedule_fires (tenant_id, id, schedule_id, scheduled_for, status, note) values ($1,$2,$3,$4,'failed',$5)`, [tenantId, newId('fire'), s.id, at.toISOString(), String((e as Error).message)])
        continue
      }
      startedAt = at
      // while an earlier time is retried, the later ones are asked for again on every tick: write each down once
      const written = r.deduped && (await db.query(`select 1 from schedule_fires where schedule_id = $1 and scheduled_for = $2 and status = 'fired' limit 1`, [s.id, at.toISOString()])).length > 0
      if (!written) await db.query(
        `insert into schedule_fires (tenant_id, id, schedule_id, scheduled_for, status, run_id, deduped, note) values ($1,$2,$3,$4,'fired',$5,$6,$7)`,
        [tenantId, newId('fire'), s.id, at.toISOString(), r.runId, r.deduped, missedNote(at, now, grace)],
      )
      if (r.deduped) deduped++
      else fired++
    }
    const unlisted = dropped + Math.max(0, skip.length - SKIPPED_LISTED)
    if (unlisted) await db.query(`insert into schedule_fires (tenant_id, id, schedule_id, scheduled_for, status, note) values ($1,$2,$3,$4,'skipped',$5)`, [tenantId, newId('fire'), s.id, first.toISOString(), `${unlisted} earlier missed times are not listed`])
    for (const at of skip.slice(-SKIPPED_LISTED)) {
      await db.query(`insert into schedule_fires (tenant_id, id, schedule_id, scheduled_for, status, note) values ($1,$2,$3,$4,'skipped',$5)`, [tenantId, newId('fire'), s.id, at.toISOString(), `missed, policy ${policy}`])
    }
    // A time that could not be started stays due, so the next tick tries it again (the request id is the same, so a time that did start is not started twice).
    // It is given up on after an hour, or when the missed-time policy no longer starts it: then it moves on like any missed time.
    const retry = failedAt && now.getTime() - failedAt.getTime() <= RETRY_FAILED_MS ? failedAt : undefined
    // move on only if nobody else did (compare and set on the old next time)
    await db.query('update schedules set next_run_at = $3, last_run_at = coalesce($4::timestamptz, last_run_at) where id = $1 and next_run_at = $2', [s.id, first.toISOString(), (retry ?? t).toISOString(), startedAt?.toISOString() ?? null])
    return { fired, skipped: dropped + skip.length, deduped, errors }
  }

  /** Poll until `stop()` is called, like the worker loop. */
  loop(pollMs = 15_000, onError?: (e: unknown) => void, onPass?: () => unknown): { stop: () => Promise<void> } {
    let stopped = false
    const done = (async () => {
      while (!stopped) {
        await this.tick({ onError }).then(() => onPass?.()).catch((e) => onError?.(e))
        for (let waited = 0; waited < pollMs && !stopped; waited += 250) await new Promise((r) => setTimeout(r, Math.min(250, pollMs)))
      }
    })()
    return { stop: async () => { stopped = true; await done } }
  }
}

/** Missed times written down one by one after an outage; older ones are one line with their count. */
const SKIPPED_LISTED = 100
/** How long a time that could not be started is tried again, tick after tick. */
const RETRY_FAILED_MS = 3600_000

function missedNote(at: Date, now: Date, grace: number): string | null {
  return now.getTime() - at.getTime() > grace ? `late by ${Math.round((now.getTime() - at.getTime()) / 1000)} s (missed run)` : null
}
