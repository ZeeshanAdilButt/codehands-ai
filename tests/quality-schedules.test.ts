import { describe, it, expect } from 'vitest'
import { FixedClock, createPgliteDatabase, migrate } from '@ap/adapters'
import { migrateQuality, nextCron, parseCron, zonedToUtc } from '@ap/quality'
import { T } from './helpers.ts'
import { triagePlatform } from './quality-helpers.ts'

const at = (s: string) => new Date(s)
const iso = (d: Date | undefined) => d?.toISOString()

describe('cron in a time zone', () => {
  it('finds the next time in UTC and in other zones', () => {
    expect(iso(nextCron('*/15 * * * *', at('2026-11-15T10:07:00Z')))).toBe('2026-11-15T10:15:00.000Z')
    expect(iso(nextCron('0 9 * * *', at('2026-11-15T00:00:00Z'), 'Europe/Berlin'))).toBe('2026-11-15T08:00:00.000Z')
    expect(iso(nextCron('0 9 * * *', at('2026-07-15T00:00:00Z'), 'Europe/Berlin'))).toBe('2026-07-15T07:00:00.000Z')
    expect(iso(nextCron('0 9 * * *', at('2026-11-15T08:00:00Z'), 'Europe/Berlin'))).toBe('2026-11-16T08:00:00.000Z') // strictly after
    expect(iso(nextCron('30 23 * * *', at('2026-11-15T12:00:00Z'), 'Asia/Karachi'))).toBe('2026-11-15T18:30:00.000Z')
  })

  it('reads lists, ranges, steps and names; day of month or weekday when both are set', () => {
    // Monday to Friday at 09:00
    expect(iso(nextCron('0 9 * * 1-5', at('2026-11-14T12:00:00Z')))).toBe('2026-11-16T09:00:00.000Z') // Saturday -> Monday
    expect(iso(nextCron('0 0 1 jan *', at('2026-11-15T00:00:00Z')))).toBe('2027-01-01T00:00:00.000Z')
    expect(iso(nextCron('0 8,20 * * mon', at('2026-11-16T08:30:00Z')))).toBe('2026-11-16T20:00:00.000Z')
    // the 13th or any Friday
    expect(iso(nextCron('0 0 13 * 5', at('2026-11-10T00:00:00Z')))).toBe('2026-11-13T00:00:00.000Z')
    expect(iso(nextCron('0 0 13 * 5', at('2026-11-14T00:00:00Z')))).toBe('2026-11-20T00:00:00.000Z')
    expect(parseCron('0 0 * * 7').dow.has(0)).toBe(true)
  })

  it('handles daylight saving: skips a time that does not exist, fires once on a repeated hour', () => {
    // New York springs forward on 2026-03-08: 02:30 does not exist that day
    expect(zonedToUtc(2026, 3, 8, 2, 30, 'America/New_York')).toBeUndefined()
    expect(iso(nextCron('30 2 * * *', at('2026-03-07T12:00:00Z'), 'America/New_York'))).toBe('2026-03-09T06:30:00.000Z')
    // and falls back on 2026-11-01: 01:30 happens twice, the first one is still summer time
    expect(iso(nextCron('30 1 * * *', at('2026-11-01T00:00:00Z'), 'America/New_York'))).toBe('2026-11-01T05:30:00.000Z')
    expect(iso(nextCron('30 1 * * *', at('2026-11-01T05:30:00Z'), 'America/New_York'))).toBe('2026-11-02T06:30:00.000Z')
  })

  it('rejects what it cannot read', () => {
    expect(() => parseCron('* * * *')).toThrow(/five fields/)
    expect(() => parseCron('61 * * * *')).toThrow(/outside/)
    expect(() => parseCron('a * * * *')).toThrow(/cannot read/)
    expect(() => parseCron('*/0 * * * *')).toThrow(/step/)
    expect(() => parseCron('*/5/2 * * * *')).toThrow(/step/)
    expect(() => parseCron('1-2-3 * * * *')).toThrow(/range/)
    expect(() => parseCron('0,1-5/2/ * * * *')).toThrow(/step/)
    expect(() => parseCron('0 0 * * mon-fri-')).toThrow(/range/)
  })
})

async function scheduled(start = '2026-11-15T08:00:00Z') {
  const clock = new FixedClock(at(start))
  const p = await triagePlatform({ qualityClock: clock })
  return { p, clock, s: p.quality.schedules }
}
const runsOf = async (p: Awaited<ReturnType<typeof triagePlatform>>) => (await p.root.forTenant(T).query(`select id, trigger_kind, status, input from runs where workflow = 'triage' order by created_at`)) as any[]

describe('schedules', () => {
  it('tries a time again when the run could not be started, and does not lose it', async () => {
    const { p, clock, s } = await scheduled()
    const { id } = await s.create(T, { workflow: 'triage', name: 'daily', intervalSeconds: 86400, input: { text: 'refund scheduled' }, missedPolicy: 'skip' } as any)
    const starter = (s as any).starter
    const real = starter.api.bind(starter)
    let down = true
    starter.api = async (...a: any[]) => {
      if (down) throw new Error('database is restarting')
      return real(...a)
    }
    const due = at('2026-11-16T08:00:00Z')
    clock.t = new Date(due.getTime() + 1000)
    const errs: unknown[] = []
    expect(await s.tick({ onError: (e) => errs.push(e) })).toEqual({ fired: 0, skipped: 0, deduped: 0 })
    expect(errs).toHaveLength(1)
    // the time is still due, not moved to tomorrow
    expect((await s.get(T, id)).nextRunAt).toBe(due.toISOString())
    // it fails again on the next tick: one note about it, not one per tick
    clock.t = new Date(due.getTime() + 11_000)
    await s.tick({ onError: () => {} })
    expect((await s.get(T, id)).fires.filter((f: any) => f.status === 'failed')).toHaveLength(1)
    // the database is back: the next tick starts the run of that time, once, and the schedule moves on
    down = false
    clock.t = new Date(due.getTime() + 31_000)
    expect(await s.tick()).toMatchObject({ fired: 1 })
    await p.worker.drain()
    expect(await runsOf(p)).toHaveLength(1)
    const got = await s.get(T, id)
    expect(got.nextRunAt).toBe('2026-11-17T08:00:00.000Z')
    expect(got.lastRunAt).toBe(due.toISOString())
    expect(await s.tick()).toEqual({ fired: 0, skipped: 0, deduped: 0 })
    await p.close()
  })

  it('gives up on a time that cannot be started after an hour, and moves on', async () => {
    const { p, clock, s } = await scheduled()
    const { id } = await s.create(T, { workflow: 'triage', name: 'daily', intervalSeconds: 86400, input: { text: 'x' }, missedPolicy: 'run_one' } as any)
    ;(s as any).starter.api = async () => {
      throw new Error('the workflow is gone')
    }
    const due = at('2026-11-16T08:00:00Z')
    clock.t = new Date(due.getTime() + 1000)
    await s.tick({ onError: () => {} })
    expect((await s.get(T, id)).nextRunAt).toBe(due.toISOString())
    clock.t = new Date(due.getTime() + 3600_000 + 5000)
    await s.tick({ onError: () => {} })
    expect((await s.get(T, id)).nextRunAt).toBe('2026-11-17T08:00:00.000Z')
    await p.close()
  })

  it('writes a time down once while an earlier one is retried', async () => {
    const { p, s, clock } = await scheduled()
    const { id } = await s.create(T, { workflow: 'triage', name: 'h', intervalSeconds: 600, input: { text: 'refund' }, missedPolicy: 'catch_up' })
    const starter = (s as any).starter
    const real = starter.api.bind(starter)
    starter.api = async (...a: any[]) => {
      if (a[3].requestId.endsWith('2026-11-15T08:10:00.000Z')) throw new Error('cannot start')
      return real(...a)
    }
    for (let i = 0; i < 4; i++) {
      clock.t = new Date(at('2026-11-15T08:20:01Z').getTime() + i * 15_000)
      await s.tick({ onError: () => {} })
    }
    const fires = (await s.get(T, id)).fires.map((f: any) => `${f.scheduledFor} ${f.status}`)
    expect(fires.sort()).toEqual(['2026-11-15T08:10:00.000Z failed', '2026-11-15T08:20:00.000Z fired'])
    await p.close()
  })

  it('starts a run through the queue when due, once, and keeps to the interval grid', async () => {
    const { p, clock, s } = await scheduled()
    const { id, nextRunAt } = await s.create(T, { workflow: 'triage', name: 'hourly refund check', intervalSeconds: 3600, input: { text: 'refund scheduled' }, customer: 'acme' })
    expect(nextRunAt).toBe('2026-11-15T09:00:00.000Z')
    expect(await s.tick()).toEqual({ fired: 0, skipped: 0, deduped: 0 })
    clock.t = at('2026-11-15T09:00:30Z')
    expect(await s.tick()).toEqual({ fired: 1, skipped: 0, deduped: 0 })
    expect(await s.tick()).toEqual({ fired: 0, skipped: 0, deduped: 0 })
    await p.worker.drain()
    const runs = await runsOf(p)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ status: 'finished', input: { text: 'refund scheduled' }, trigger_kind: 'schedule' }) // the Runs screen can tell a scheduled run from an API call
    const got = await s.get(T, id)
    expect(got.nextRunAt).toBe('2026-11-15T10:00:00.000Z') // not 10:00:30: a late tick does not shift the grid
    expect(got.lastRunAt).toBe('2026-11-15T09:00:00.000Z')
    expect(got.fires[0]).toMatchObject({ status: 'fired', scheduledFor: '2026-11-15T09:00:00.000Z', deduped: false })
    await p.close()
  })

  it('a second worker ticking the same fire gets the dedupe key, not a second run', async () => {
    const { p, clock, s } = await scheduled()
    const { id } = await s.create(T, { workflow: 'triage', name: 'x', intervalSeconds: 3600, input: { text: 'a' } })
    clock.t = at('2026-11-15T09:00:10Z')
    await s.tick()
    // another process read the schedule before the first moved it on: put the old next time back
    await p.root.forTenant(T).query(`update schedules set next_run_at = '2026-11-15T09:00:00Z' where id = $1`, [id])
    expect(await s.tick()).toEqual({ fired: 0, skipped: 0, deduped: 1 })
    expect(await runsOf(p)).toHaveLength(1)
    await p.close()
  })

  it('runs in the schedule time zone from a cron expression', async () => {
    const { p, clock, s } = await scheduled('2026-11-15T00:00:00Z')
    const { nextRunAt } = await s.create(T, { workflow: 'triage', name: 'morning', cron: '0 9 * * *', timezone: 'Europe/Berlin', input: { text: 'refund' } })
    expect(nextRunAt).toBe('2026-11-15T08:00:00.000Z')
    clock.t = at('2026-11-15T08:00:05Z')
    expect((await s.tick()).fired).toBe(1)
    expect((await s.list(T))[0].nextRunAt).toBe('2026-11-16T08:00:00.000Z')
    await p.close()
  })

  it.each([
    ['skip', '2026-11-15T13:30:00Z', { fired: 0, skipped: 5 }, '2026-11-15T14:00:00.000Z'],
    ['skip', '2026-11-15T13:00:30Z', { fired: 1, skipped: 4 }, '2026-11-15T14:00:00.000Z'], // the latest fire is on time
    ['run_one', '2026-11-15T13:30:00Z', { fired: 1, skipped: 4 }, '2026-11-15T14:00:00.000Z'],
    ['catch_up', '2026-11-15T13:30:00Z', { fired: 3, skipped: 2 }, '2026-11-15T14:00:00.000Z'],
  ] as const)('after downtime, policy %s at %s', async (policy, now, expected, next) => {
    const { p, clock, s } = await scheduled()
    const { id } = await s.create(T, { workflow: 'triage', name: 'p', intervalSeconds: 3600, input: { text: 'refund' }, missedPolicy: policy, maxCatchUp: 3 })
    clock.t = at(now)
    expect(await s.tick()).toMatchObject({ ...expected, deduped: 0 })
    const got = await s.get(T, id)
    expect(got.nextRunAt).toBe(next)
    expect(got.fires.filter((f) => f.status === 'fired')).toHaveLength(expected.fired)
    expect(got.fires.filter((f) => f.status === 'skipped')).toHaveLength(expected.skipped)
    if (policy === 'catch_up') expect(got.fires.filter((f) => f.status === 'fired').map((f) => f.scheduledFor).sort()).toEqual(['2026-11-15T11:00:00.000Z', '2026-11-15T12:00:00.000Z', '2026-11-15T13:00:00.000Z'])
    await p.worker.drain()
    expect((await runsOf(p)).length).toBe(expected.fired)
    await p.close()
  })

  it('after a long outage starts one run, and writes down a bounded number of missed times', async () => {
    const { p, clock, s } = await scheduled()
    const { id } = await s.create(T, { workflow: 'triage', name: 'p', intervalSeconds: 10, input: { text: 'refund' }, missedPolicy: 'run_one' })
    clock.t = at('2026-11-17T08:00:00Z')
    expect(await s.tick()).toEqual({ fired: 1, skipped: 17_279, deduped: 0 })
    expect(await s.tick()).toEqual({ fired: 0, skipped: 0, deduped: 0 })
    const rows = await p.root.query(`select status, note from schedule_fires where schedule_id = $1`, [id])
    expect(rows).toHaveLength(102)
    expect(rows.filter((r) => r.note === '17179 earlier missed times are not listed')).toHaveLength(1)
    await p.close()
  })

  it('a month of missed minutes in a time zone is worked out in seconds', async () => {
    const { p, clock, s } = await scheduled()
    await s.create(T, { workflow: 'triage', name: 'p', cron: '* * * * *', timezone: 'Europe/Berlin', input: { text: 'refund' }, missedPolicy: 'run_one' })
    clock.t = at('2026-12-15T08:00:00Z')
    expect(await s.tick()).toMatchObject({ fired: 1, skipped: 43_199 })
    await p.close()
  }, 60_000)

  it('a paused schedule never fires, and resuming starts from now with no backlog', async () => {
    const { p, clock, s } = await scheduled()
    const { id } = await s.create(T, { workflow: 'triage', name: 'p', intervalSeconds: 3600, input: { text: 'refund' }, missedPolicy: 'catch_up' })
    await s.setPaused(T, id, true)
    clock.t = at('2026-11-15T12:30:00Z')
    expect(await s.tick()).toEqual({ fired: 0, skipped: 0, deduped: 0 })
    expect((await s.get(T, id)).paused).toBe(true)
    const r = await s.setPaused(T, id, false)
    expect(r.nextRunAt).toBe('2026-11-15T13:00:00.000Z')
    expect(await s.tick()).toEqual({ fired: 0, skipped: 0, deduped: 0 })
    clock.t = at('2026-11-15T13:00:10Z')
    expect((await s.tick()).fired).toBe(1)
    await p.close()
  })

  it('validates, previews, edits and removes', async () => {
    const { p, s } = await scheduled()
    await expect(s.create(T, { workflow: 'triage', name: 'x' })).rejects.toThrow(/cron expression or intervalSeconds/)
    await expect(s.create(T, { workflow: 'triage', name: 'x', cron: '* * * * *', intervalSeconds: 60 })).rejects.toThrow(/either/)
    await expect(s.create(T, { workflow: 'triage', name: 'x', cron: '* * * * *', timezone: 'Mars/Base' })).rejects.toThrow(/unknown time zone/)
    await expect(s.create(T, { workflow: 'triage', name: 'x', intervalSeconds: 5 })).rejects.toThrow(/at least 10/)
    expect(s.preview({ cron: '0 9 * * 1', timezone: 'UTC', count: 2 })).toEqual(['2026-11-16T09:00:00.000Z', '2026-11-23T09:00:00.000Z'])
    const { id } = await s.create(T, { workflow: 'triage', name: 'x', intervalSeconds: 3600, input: { text: 'a' } })
    await s.update(T, id, { cron: '0 6 * * *', timezone: 'Asia/Karachi' })
    const u = await s.get(T, id)
    expect(u).toMatchObject({ kind: 'cron', cron: '0 6 * * *', intervalSeconds: null, nextRunAt: '2026-11-16T01:00:00.000Z' })
    await s.remove(T, id)
    expect(await s.list(T)).toEqual([])
    await expect(s.get(T, id)).rejects.toThrow(/not found/)
    await p.close()
  })
})

describe('quality tables', () => {
  it('migrate once and keep tenants apart', async () => {
    const root = await createPgliteDatabase()
    await migrate(root)
    expect(await migrateQuality(root)).toEqual([1, 2, 3, 4])
    expect(await migrateQuality(root)).toEqual([])
    await root.query(`insert into tenants (id, name) values ('a','A'),('b','B')`)
    const ins = (t: string) => root.forTenant(t).query(`insert into schedules (tenant_id, id, workflow, name, kind, interval_seconds) values ($1,$2,'w','n','interval',60)`, [t, `s_${t}`])
    await ins('a')
    await ins('b')
    expect((await root.forTenant('a').query('select id from schedules')).map((r) => r.id)).toEqual(['s_a'])
    await expect(root.forTenant('a').query(`insert into judges (tenant_id, id, workflow, node_id, name, model) values ('b','j','w','n','n','m')`)).rejects.toThrow()
    await root.close()
  })
})
