/**
 * A year of history in 20 workspaces, then 295 runs (135 on the embedded database, which has one connection) through two workers of which one job holder dies, and answers of
 * which half never reach the queue. Skipped unless AP_LOAD is set, so `pnpm test` stays fast:
 *
 *   AP_LOAD=1 pnpm exec vitest run tests/load.test.ts
 *
 * With AP_TEST_POSTGRES_URL it makes its own database on that server and drops it at the end; without it, the embedded
 * one. The counts must hold anywhere. The time limits are about three times what was measured on one Windows PC.
 * On Postgres the dead worker is a process of its own that is killed (load-worker.ts). The embedded database cannot be
 * shared by two processes, so there a worker that stops answering inside this one stands in for it.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { PgQueue } from '@ap/adapters'
import type { Platform } from '@ap/control-api'
import { RUN_QUEUE, Worker } from '@ap/services'
import { components, gate, hold } from './load-components.ts'
import { deploy, miniPlatform } from './helpers.ts'

const url = process.env.AP_TEST_POSTGRES_URL
// a server database needs one key for every process on it; the killed worker inherits it
if (url) process.env.AP_EXECUTION_KEY ??= randomBytes(32).toString('hex')
const WORKSPACES = Array.from({ length: 20 }, (_, i) => `w${String(i + 1).padStart(2, '0')}`)
const BIG = WORKSPACES[0]
const BIG_HISTORY = 20_000
const SMALL_HISTORY = 500
const DETAILED = 2000
/** The big workspace's live runs. The other 19 have five each. */
const BIG_LIVE = url ? 200 : 40
const LIVE = BIG_LIVE + 19 * 5

const PLAIN = `
workflow: plain
nodes:
  start: { use: triggers/manual }
  act: { use: actions/effect, in: { n: $.trigger.n } }
edges:
  - start -> act
`
const REVIEWED = `
workflow: reviewed
nodes:
  start: { use: triggers/manual }
  r: { use: reviews/ask, in: { n: $.trigger.n } }
  act: { use: actions/effect, in: { n: $.trigger.n } }
edges:
  - start -> r
  - r.approve -> act
`

/** Times are taken on the big workspace, the one with the long history. */
const LIMITS_MS = { live: url ? 120_000 : 150_000, search: 2000, page: 200, dashboard: 1000, claim: 150, heapMb: 300 }

describe.skipIf(!process.env.AP_LOAD)('load: long history, many workspaces, a lost worker', () => {
  const name = `ap_load_${process.pid}_${Date.now()}`
  const target = url ? new URL(url) : undefined
  if (target) target.pathname = `/${name}`
  let p: Platform
  const admin = async (sql: string) => {
    const c = new pg.Client({ connectionString: url })
    await c.connect()
    try {
      await c.query(sql)
    } finally {
      await c.end()
    }
  }
  const count = async (sql: string) => (await p.root.query<{ n: number }>(`select count(*)::int as n from ${sql}`))[0].n
  const measured: Record<string, number> = {}
  const timed = async <X>(what: string, times: number, f: () => Promise<X>) => {
    let slowest = 0
    for (let i = 0; i < times; i++) {
      const at = performance.now()
      await f()
      slowest = Math.max(slowest, performance.now() - at)
    }
    measured[what] = Math.round(slowest)
    return slowest
  }

  beforeAll(async () => {
    if (url) await admin(`create database ${name}`)
    p = await miniPlatform(components, { log: { info() {}, warn() {}, error() {} }, ...(target ? { databaseUrl: target.href } : {}) })
    await p.root.exec('create table load_effects (run_id text not null, key text not null)')
    hold.write = (runId, key) => p.root.query('insert into load_effects (run_id, key) values ($1,$2)', [runId, key])
    for (const t of WORKSPACES) {
      await p.services.admin.ensureTenant(t)
      await deploy(p, PLAIN, t)
      await deploy(p, REVIEWED, t)
    }
    const at = performance.now()
    for (const t of WORKSPACES) {
      const n = t === BIG ? BIG_HISTORY : SMALL_HISTORY
      // spread over twelve months, one in twenty failed
      await p.root.query(`insert into runs (id, tenant_id, workflow, status, mode, trigger_kind, customer, input, error, cost_usd, created_at, started_at, finished_at)
        select $1 || '-' || x, $1, 'plain', case when x % 20 = 0 then 'failed' else 'finished' end, 'live', 'api', 'c' || (x % 7), '{"n":1}'::jsonb,
          case when x % 20 = 0 then 'box "act" failed: not found ' || x end, 0.01, ts, ts, ts + interval '2 seconds'
        from (select x, now() - (x * interval '365 days' / $2) as ts from generate_series(1, $2::int) x) g`, [t, n])
      await p.root.query(`insert into node_runs (id, tenant_id, run_id, node_id, visit, attempt, status, started_at, ms)
        select r.id || '-' || b, r.tenant_id, r.id, b, 1, 1, 'ok', r.created_at, 100 from runs r, unnest(array['start','act','end']) b where r.tenant_id = $1`, [t])
    }
    const recent = `from runs where tenant_id = $1 order by created_at desc limit ${DETAILED}`
    await p.root.query(`insert into events (tenant_id, run_id, seq, type, ts, data) select r.tenant_id, r.id, s, 'node.finished', r.created_at, '{}'::jsonb from (select * ${recent}) r, generate_series(1, 6) s`, [BIG])
    await p.root.query(`insert into reviews (id, tenant_id, run_id, node_id, workflow, status, answered_at) select 'rv-' || id, tenant_id, id, 'r', 'plain', 'answered', created_at ${recent}`, [BIG])
    await p.root.query(`insert into audit_log (tenant_id, actor, action) select $1, 'owner', 'run.viewed' from generate_series(1, ${DETAILED})`, [BIG])
    await p.root.exec('analyze')
    measured.seed = Math.round(performance.now() - at)
  }, 180_000)

  afterAll(async () => {
    console.log(`load test on ${url ? 'Postgres' : 'the embedded database'}, milliseconds (heap in MB): ${JSON.stringify(measured)}`)
    await p?.close()
    if (url) await admin(`drop database if exists ${name} with (force)`)
  })

  /** A worker process that is killed once all four of its jobs have acted on the outside. */
  async function killedWorker(database: string) {
    const env: NodeJS.ProcessEnv = { ...process.env, AP_LOAD_DATABASE: database }
    delete env.ANTHROPIC_API_KEY
    const child = spawn(process.execPath, ['--import', 'tsx', 'tests/load-worker.ts'], { cwd: fileURLToPath(new URL('..', import.meta.url)), env, stdio: ['ignore', 'ignore', 'inherit'] })
    const gone = new Promise((r) => child.once('exit', r))
    try {
      for (let i = 0; i < 600 && child.exitCode === null && (await count('load_effects')) < 4; i++) await new Promise((r) => setTimeout(r, 100))
      expect(await count(`queue_messages where status = 'active'`)).toBe(4)
      expect(await count('load_effects')).toBe(4)
    } finally {
      child.kill('SIGKILL')
      await gone
    }
  }

  /** The same inside this process: its jobs never end, its heartbeats and completions do nothing. */
  async function silentWorker() {
    const silent = new PgQueue(p.root, { maxAttempts: 5 })
    silent.touch = async () => true
    silent.complete = async () => {}
    const lost = new Worker(silent, p.engine, { heartbeatMs: 3_600_000 })
    gate.closed = true
    for (let i = 0; i < 4; i++) void lost.tick().catch(() => {})
    for (let i = 0; i < 3000 && gate.waiting < 4; i++) await new Promise((r) => setTimeout(r, 10))
    expect(gate.waiting).toBe(4)
    gate.closed = false
  }

  it('finishes every run, although one worker is lost and half of the answers never reach the queue', async () => {
    const live: { t: string; runId: string }[] = []
    const reviewed: typeof live = []
    const add = async (t: string, workflow: string) => {
      const { runId } = await p.engine.createRun({ tenantId: t, workflow, input: { n: 1 }, triggerKind: 'api' })
      await p.queue.enqueue({ tenantId: t, queue: RUN_QUEUE, payload: { type: 'start', runId }, dedupeKey: `start:${runId}` })
      live.push({ t, runId })
      if (workflow === 'reviewed') reviewed.push({ t, runId })
    }
    // the big workspace first, so its backlog is in front of everybody else; two runs of each workspace end at a review
    for (let i = 0; i < BIG_LIVE; i++) await add(BIG, i >= BIG_LIVE - 2 ? 'reviewed' : 'plain')
    for (const t of WORKSPACES.slice(1)) for (let i = 0; i < 5; i++) await add(t, i >= 3 ? 'reviewed' : 'plain')
    expect([live.length, reviewed.length]).toEqual([LIVE, 40])

    const heap = process.memoryUsage().heapUsed
    const at = performance.now()

    // the lost worker: it takes four jobs, acts on the outside, and is never heard of again
    if (target) await killedWorker(target.href)
    else await silentWorker()
    await p.root.query(`update queue_messages set locked_at = now() - interval '1 hour' where status = 'active'`)

    const claimedBy: string[] = []
    const claim = p.queue.claim.bind(p.queue)
    p.queue.claim = async (queue: string, o?: { workerId?: string }) => {
      const m = await claim(queue, o)
      if (m) claimedBy.push(m.tenantId)
      return m
    }
    const drain = async () => {
      const lane = async (w: Worker) => {
        while (await w.tick()) {}
      }
      const workers = [new Worker(p.queue, p.engine, { workerId: 'one' }), new Worker(p.queue, p.engine, { workerId: 'two' })]
      // a lane that found nothing while others were still busy looks again
      do await Promise.all(workers.flatMap((w) => Array.from({ length: 4 }, () => lane(w))))
      while (await count(`queue_messages where status in ('ready','active') and run_at <= now()`))
    }
    await drain()
    expect(await count(`runs where status = 'waiting'`)).toBe(40)

    const open = await p.root.query<{ id: string; tenant_id: string }>(`select id, tenant_id from reviews where status = 'asked' order by id`)
    for (const [i, v] of open.entries()) {
      if (i % 2) await p.services.runs.answerReview(v.tenant_id, v.id, { decision: 'approve' })
      else await p.root.query(`update reviews set status = 'answered', answer = '{"decision":"approve"}'::jsonb, answered_at = now() where id = $1`, [v.id])
    }
    for (const t of WORKSPACES) await p.services.recovery.sweep(t, { olderThanMs: 0 })
    await drain()
    const took = performance.now() - at
    measured.live = Math.round(took)
    measured.heapMb = Math.round((process.memoryUsage().heapUsed - heap) / 1e6)

    const ids = live.map((r) => r.runId)
    const mine = async (sql: string) => (await p.root.query<{ n: number }>(sql, [ids]))[0].n
    expect(await mine(`select count(*)::int as n from runs where id = any($1::text[]) and status = 'finished'`)).toBe(LIVE)
    expect(await count(`runs where status in ('queued','running','waiting')`)).toBe(0)
    expect(await count(`queue_messages where status in ('active','failed')`)).toBe(0)
    // one key per run, written again only by the runs the lost worker had in hand
    expect(await mine(`select count(*)::int as n from (select run_id from load_effects where run_id = any($1::text[]) group by run_id having count(distinct key) = 1) x`)).toBe(LIVE)
    expect(await mine(`select (count(*) - count(distinct run_id))::int as n from load_effects where run_id = any($1::text[])`)).toBeLessThanOrEqual(4)
    for (const t of WORKSPACES.slice(1)) expect(claimedBy.slice(0, 40), t).toContain(t)
    expect(await mine(`select count(*)::int as n from checkpoints where thread_id = any($1::text[])`)).toBe(0)
    expect(await mine(`select count(*)::int as n from (select run_id from events where run_id = any($1::text[]) group by run_id having count(*) <> max(seq) or min(seq) <> 1) x`)).toBe(0)
    expect(took).toBeLessThan(LIMITS_MS.live)
    expect(measured.heapMb).toBeLessThan(LIMITS_MS.heapMb)
  }, 240_000)

  it('answers the screens of the big workspace quickly, and takes a job from a long backlog quickly', async () => {
    const one = `${BIG}-1`
    expect(await timed('search', 5, () => p.services.runs.search(BIG))).toBeLessThan(LIMITS_MS.search)
    expect(await timed('runPage', 5, () => p.services.runs.get(BIG, one))).toBeLessThan(LIMITS_MS.page)
    expect(await timed('audit', 5, () => p.services.admin.audit(BIG))).toBeLessThan(LIMITS_MS.page)
    expect(await timed('costs30days', 3, () => p.quality.costs.dashboard(BIG, { from: new Date(Date.now() - 30 * 86_400_000) }))).toBeLessThan(LIMITS_MS.dashboard)
    expect(await timed('failureGroups', 3, () => p.quality.clusters.clusters(BIG, { workflow: 'plain', days: 14 }))).toBeLessThan(LIMITS_MS.dashboard)
    await p.root.query(`insert into queue_messages (id, tenant_id, queue, payload) select 'b' || x, $1, 'backlog', jsonb_build_object('runId', 'b' || x) from generate_series(1, 5000) x`, [BIG])
    await p.root.exec('analyze queue_messages')
    expect(await timed('claim', 10, () => p.queue.claim('backlog'))).toBeLessThan(LIMITS_MS.claim)
  }, 60_000)
})
