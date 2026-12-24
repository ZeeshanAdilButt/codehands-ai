import { describe, it, expect, afterEach } from 'vitest'
import { createLogger, createPgliteDatabase, MemoryMailer } from '@ap/adapters'
import { findProblems, runOperatorCheck, statusReport, type PlatformOptions, TIMER_LIMITS } from '@ap/control-api'
import { HeartbeatService } from '@ap/services'
import type { DatabaseRoot, HttpRequest } from '@ap/ports'
import { manual, miniPlatform, T } from './helpers.ts'

const HOOK = 'https://hooks.slack.com/services/T000/B000/not-a-real-token'
const PING = 'https://ping.example.test/check/not-a-real-id'
const HOUR = 3600_000

const env = { AP_OPERATOR_SLACK_WEBHOOK: HOOK }
const closers: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c()
})

async function setup(o: PlatformOptions = {}) {
  const calls: HttpRequest[] = []
  const fail = { on: false }
  const lines: string[] = []
  const http = {
    request: async (r: HttpRequest) => {
      calls.push(r)
      if (fail.on) throw new Error(`could not reach ${r.url}`)
      return { status: 200, headers: {}, body: 'ok' }
    },
  }
  const mail = new MemoryMailer()
  const p = await miniPlatform([manual], { alertHttp: http, mailer: mail, publicUrl: 'https://app.example.test', log: createLogger({ write: (l) => lines.push(l) }), env, ...o })
  closers.push(() => p.close())
  const beats = new HeartbeatService(p.root)
  /** Every timer and one worker, `age` seconds ago. */
  const allAlive = async (age = 0) => {
    for (const n of Object.keys(TIMER_LIMITS)) await beats.beat(`timer:${n}`, 'api')
    await beats.beat('worker', 'w1')
    await aged('%', '%', age)
  }
  const aged = (name: string, instance: string, seconds: number) => p.root.query(`update heartbeats set at = now() - make_interval(secs => $3) where name like $1 and instance like $2`, [name, instance, seconds])
  const posts = () => calls.filter((c) => c.url === HOOK).map((c) => (c.body as { text: string }).text)
  const check = (uptimeMs = HOUR, more: Record<string, string> = {}, ping = false) => runOperatorCheck(p, { uptimeMs, env: { ...env, ...more }, ping })
  const keys = async (uptimeMs = HOUR, more: Record<string, string> = {}) => (await findProblems({ root: p.root, env: { ...env, ...more }, uptimeMs })).problems.map((x) => x.key)
  return { p, beats, allAlive, aged, calls, posts, fail, lines, mail, check, keys }
}

describe('operator alerts', () => {
  it('says once that the workers stopped, also with a second process, and once that they came back', async () => {
    const root: DatabaseRoot = await createPgliteDatabase()
    closers.push(() => root.close())
    const a = await setup({ database: root })
    const b = await setup({ database: root })
    await a.allAlive()
    await a.aged('worker', '%', 600)
    await a.check()
    expect(a.posts()).toHaveLength(1)
    expect(a.posts()[0]).toContain('https://app.example.test')
    expect(a.posts()[0]).toContain('worker')
    await a.check()
    await b.check()
    expect(a.posts()).toHaveLength(1)
    expect(b.posts()).toHaveLength(0)
    await a.beats.beat('worker', 'w1')
    await b.check()
    expect(b.posts()).toHaveLength(1)
    expect(b.posts()[0]).toContain('Recovered')
    expect(await root.query('select key from operator_alerts')).toEqual([])
  })

  it('does not resolve a problem before the process has been up for 10 minutes', async () => {
    const s = await setup()
    await s.allAlive()
    await s.aged('worker', '%', 600)
    await s.check()
    await s.beats.beat('worker', 'w1')
    await s.check(5 * 60_000)
    expect(s.posts()).toHaveLength(1)
  })

  it('pings the outside check only while nothing critical is open', async () => {
    const s = await setup()
    await s.allAlive()
    const pings = () => s.calls.filter((c) => c.url === PING && c.method === 'GET').length
    await s.check(HOUR, { AP_HEARTBEAT_URL: PING }, true)
    expect(pings()).toBe(1)
    await s.aged('timer:alerts', '%', 600)
    await s.check(HOUR, { AP_HEARTBEAT_URL: PING }, true)
    expect(pings()).toBe(1)
  })

  it('says when the daily clean-up has stopped, and not while it is a day old', async () => {
    const s = await setup()
    await s.allAlive()
    await s.aged('timer:housekeeping', '%', 25 * 3600)
    expect(await s.keys()).toEqual([])
    await s.aged('timer:housekeeping', '%', 6 * 24 * 3600)
    expect(await s.keys()).toEqual(['timer:housekeeping'])
  })

  it('raises nothing right after the start, for one stale row beside a fresh one, or for a busy workspace', async () => {
    const s = await setup()
    expect(await s.keys(30_000)).toEqual([])
    await s.allAlive()
    await s.beats.beat('worker', 'old-host')
    await s.beats.beat('timer:schedules', 'old-host')
    await s.aged('%', 'old-host', 3600)
    expect(await s.keys()).toEqual([])
    const job = (id: string, status: string, runAt: string, lockedAt: string) =>
      s.p.root.query(`insert into queue_messages (id, tenant_id, queue, payload, status, run_at, locked_at) values ($1,$2,'runs','{}',$3, now() + $4::interval, now() + $5::interval)`, [id, T, status, runAt, lockedAt])
    await job('later', 'ready', '1 hour', '0')
    expect(await s.keys()).toEqual([])
    for (let i = 0; i < 4; i++) await job(`a${i}`, 'active', '-1 hour', '-10 seconds')
    await job('old', 'ready', '-1 hour', '0')
    expect(await s.keys()).toEqual([])
    await s.p.root.query(`update queue_messages set locked_at = now() - interval '10 minutes' where status = 'active'`)
    expect(await s.keys()).toEqual(['queue_stuck'])
  })

  it('sees failing live runs, failing model calls and an old backup', async () => {
    const s = await setup()
    await s.allAlive()
    const run = (id: string, status: string, mode = 'live') => s.p.root.query(`insert into runs (id, tenant_id, workflow, status, mode, finished_at) values ($1,$2,'w',$3,$4,now())`, [id, T, status, mode])
    for (let i = 0; i < 5; i++) await run(`t${i}`, 'failed', 'test')
    expect(await s.keys()).toEqual([])
    for (let i = 0; i < 3; i++) await run(`f${i}`, 'failed')
    for (let i = 0; i < 2; i++) await run(`ok${i}`, 'finished')
    for (let i = 0; i < 3; i++) await s.p.root.query(`insert into events (tenant_id, run_id, seq, type, ts, data) values ($1,'f0',$2,'call.model',now(),'{"name":"m","error":"no credit"}')`, [T, i + 1])
    expect(await s.keys()).toEqual(['runs_failing', 'model_errors'])
    expect(await s.keys(HOUR, { AP_BACKUP_MAX_AGE_HOURS: '26' })).toContain('backup_old')
    await s.beats.beat('backup', 'compose')
    expect(await s.keys(HOUR, { AP_BACKUP_MAX_AGE_HOURS: '26' })).not.toContain('backup_old')
  })

  it('emails each address, and keeps the webhook address out of the log when it fails, then tries again', async () => {
    const s = await setup()
    await s.allAlive()
    await s.aged('worker', '%', 600)
    s.fail.on = true
    await s.check()
    expect(s.lines.join('\n')).toContain('operator alert not sent')
    expect(s.lines.join('\n')).not.toContain('not-a-real-token')
    s.fail.on = false
    await s.check(HOUR, { AP_OPERATOR_EMAIL: 'ops@example.test, second@example.test' })
    expect(s.posts()).toHaveLength(2)
    expect(s.mail.sent.map((m) => m.to)).toEqual(['ops@example.test', 'second@example.test'])
  })

  it('ops status says what is wrong, and whether it is critical', async () => {
    const s = await setup()
    await s.allAlive()
    expect(await statusReport(s.p.root, {})).toMatchObject({ critical: false, text: expect.stringContaining('No problem found.') })
    await s.aged('worker', '%', 600)
    await s.check()
    const bad = await statusReport(s.p.root, {})
    expect(bad.critical).toBe(true)
    expect(bad.text).toMatch(/critical\s+no worker is running/)
    expect(bad.text).toContain('timer:alerts')
    expect(bad.text).toContain('still open')
  })

  it('a database that does not answer is said directly, with a pause between messages', async () => {
    const s = await setup()
    const query = s.p.root.query.bind(s.p.root)
    s.p.root.query = (async () => {
      throw new Error('connection refused')
    }) as typeof query
    await s.check(HOUR, { AP_HEARTBEAT_URL: PING }, true)
    await s.check()
    s.p.root.query = query
    expect(s.posts()).toHaveLength(1)
    expect(s.posts()[0]).toContain('database')
    expect(s.calls.filter((c) => c.url === PING)).toHaveLength(0)
  })
})
