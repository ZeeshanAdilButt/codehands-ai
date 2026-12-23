/**
 * Races that only a real Postgres server can show: the embedded database has one connection, so two writers never
 * overlap there. Set AP_TEST_POSTGRES_URL to a server where this login may create databases; without it the whole
 * file is skipped. The file makes its own database and drops it at the end.
 *
 *   docker run --rm -d -e POSTGRES_PASSWORD=race -p 127.0.0.1:55432:5432 postgres:16-alpine
 *   AP_TEST_POSTGRES_URL=postgres://postgres:race@127.0.0.1:55432/postgres pnpm exec vitest run tests/postgres-races.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { z } from 'zod'
import { defineComponent, library } from '@ap/components'
import { ConflictError } from '@ap/core'
import { RUN_QUEUE, Worker } from '@ap/services'
import type { Platform } from '@ap/control-api'
import { deploy, double, manual, miniPlatform, T } from './helpers.ts'

const forEach = library.find((c) => c.name === 'flow/for-each')!

const url = process.env.AP_TEST_POSTGRES_URL

/** How often each box really ran, over both workers. */
const ran: Record<string, number> = {}
const counted = defineComponent({
  kind: 'code',
  name: 'code/counted',
  config: z.object({ as: z.string() }),
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run({ input, config }) {
    ran[config.as] = (ran[config.as] ?? 0) + 1
    await new Promise((r) => setTimeout(r, 100))
    return input
  },
})
const ask = defineComponent({
  kind: 'review',
  name: 'reviews/ask',
  config: z.object({}),
  ports: ['approved', 'rejected'],
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number(), by: z.string() }),
  async run({ input, ctx }) {
    const a = await ctx.askHuman({ question: 'ok?', options: ['approved', 'rejected'] })
    return { $port: a.decision, output: { n: input.n, by: a.by ?? '' } }
  },
})

const wf = `workflow: race
version: 1
nodes:
  start: { use: triggers/manual }
  before: { use: code/counted, in: { n: $.trigger.n }, config: { as: before } }
  check: { use: reviews/ask, in: { n: $.nodes.before.n } }
  yes: { use: code/counted, in: { n: $.nodes.check.n }, config: { as: yes } }
  no: { use: code/counted, in: { n: $.nodes.check.n }, config: { as: no } }
edges:
  - start -> before
  - before -> check
  - check.approved -> yes
  - check.rejected -> no
`

describe.skipIf(!url)('races on real Postgres', () => {
  const name = `ap_race_${process.pid}_${Date.now()}`
  const target = url ? new URL(url) : undefined
  if (target) target.pathname = `/${name}`
  /** Two processes on one database: each has its own connections and knows nothing the other holds in memory. */
  let a: Platform
  let b: Platform

  const admin = async (sql: string) => {
    const c = new pg.Client({ connectionString: url })
    await c.connect()
    try {
      await c.query(sql)
    } finally {
      await c.end()
    }
  }
  /**
   * Holds a transaction open at one statement, so the two sides of a race always overlap instead of only sometimes.
   * Returns the function that takes the delay away again.
   */
  const slow = async (table: string, event: 'insert' | 'update', when = '') => {
    await a.root.exec(`create or replace function ap_test_slow() returns trigger language plpgsql as $$ begin perform pg_sleep(0.3); return new; end $$;
      create trigger ap_test_slow before ${event} on ${table} for each row ${when ? `when (${when})` : ''} execute function ap_test_slow();`)
    return () => a.root.exec(`drop trigger ap_test_slow on ${table}`)
  }

  beforeAll(async () => {
    await admin(`create database ${name}`)
    const testKey = process.env.AP_EXECUTION_KEY ?? '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    a = await miniPlatform([manual, double, counted, ask, forEach], { databaseUrl: target!.href, env: { AP_EXECUTION_KEY: testKey } })
    b = await miniPlatform([manual, double, counted, ask, forEach], { databaseUrl: target!.href, autoMigrate: false, env: { AP_EXECUTION_KEY: testKey } })
    await deploy(a, wf)
  })
  afterAll(async () => {
    await a?.close()
    await b?.close()
    if (url) await admin(`drop database if exists ${name} with (force)`)
  })

  it('two workers never claim two messages of the same run', async () => {
    for (const type of ['start', 'resume']) await a.queue.enqueue({ tenantId: T, queue: 'claim-race', payload: { type, runId: 'run_same' } })
    const undo = await slow('queue_messages', 'update', `new.status = 'active'`)
    const claimed = await Promise.all([a.queue.claim('claim-race'), b.queue.claim('claim-race')])
    await undo()
    expect(claimed.filter(Boolean)).toHaveLength(1)
  })

  it('the limit of runs at once per workspace holds when workers claim together', async () => {
    for (const runId of ['r1', 'r2', 'r3']) await a.queue.enqueue({ tenantId: T, queue: 'limit-race', payload: { type: 'start', runId } })
    const { PgQueue } = await import('@ap/adapters')
    const undo = await slow('queue_messages', 'update', `new.status = 'active'`)
    const claimed = await Promise.all([a, b].map((p) => new PgQueue(p.root, { maxPerTenant: 1 }).claim('limit-race')))
    await undo()
    expect(claimed.filter(Boolean)).toHaveLength(1)
  })

  it('two workers can write events of the same run at the same time', async () => {
    const { runId } = await a.engine.createRun({ tenantId: T, workflow: 'race', input: { n: 1 }, triggerKind: 'api' })
    const { Recorder } = await import('@ap/runtime')
    const undo = await slow('events', 'insert')
    const write = (p: Platform, tool: string) => new Recorder(p.root.forTenant(T)).write({ tenantId: T, runId, type: 'runner.event', data: { tool } })
    const done = await Promise.allSettled([write(a, 'one'), write(b, 'two')])
    await undo()
    expect(done.map((d) => d.status)).toEqual(['fulfilled', 'fulfilled'])
    const seq = await a.root.query('select seq from events where run_id = $1 order by seq', [runId])
    expect(seq.map((r) => r.seq)).toEqual([1, 2, 3])
  })

  it('the same event delivered twice at once starts one run, and each box runs once', async () => {
    for (const k of Object.keys(ran)) delete ran[k]
    await a.services.ingress.defineSource(T, { name: 'hook', kind: 'webhook', workflow: 'race' })
    const undo = await slow('runs', 'insert')
    const got = await Promise.all([a, b].map((p) => p.services.ingress.webhook(T, 'hook', { n: 7 }, { 'idempotency-key': 'evt-1' })))
    await undo()
    expect(got[0].runId).toBe(got[1].runId)
    expect(got.map((g) => g.deduped).sort()).toEqual([false, true])
    await Promise.all([a.worker.drain(), b.worker.drain()])
    expect(ran).toEqual({ before: 1 })
    expect((await a.services.runs.get(T, got[0].runId))!.run.status).toBe('waiting')
  })

  it('two people answering the same review: one wins, the other is told, and only the winner is acted on', async () => {
    for (const k of Object.keys(ran)) delete ran[k]
    const { runId } = await a.services.ingress.api(T, 'race', { n: 3 })
    await Promise.all([a.worker.drain(), b.worker.drain()])
    const review = (await a.services.runs.openReviews(T)).find((r) => r.runId === runId)!
    const undo = await slow('reviews', 'update')
    const answers = [{ decision: 'approved', by: 'ann' }, { decision: 'rejected', by: 'bob' }]
    const got = await Promise.allSettled([a, b].map((p, i) => p.services.runs.answerReview(T, review.id, answers[i])))
    await undo()
    expect(got.filter((g) => g.status === 'fulfilled')).toHaveLength(1)
    const lost = got.find((g) => g.status === 'rejected') as PromiseRejectedResult
    expect(lost.reason).toBeInstanceOf(ConflictError)
    const winner = answers[got.findIndex((g) => g.status === 'fulfilled')]
    expect(lost.reason.message).toContain(winner.by)

    await Promise.all([a.worker.drain(), b.worker.drain()])
    const view = (await a.services.runs.get(T, runId))!
    expect(view.run.status).toBe('finished')
    expect(view.reviews[0].answeredBy).toBe(winner.by)
    expect(ran).toEqual({ before: 1, [winner.decision === 'approved' ? 'yes' : 'no']: 1 })
  })

  it('a for-each that takes items at once records every item once, with no gap or clash in the log', async () => {
    for (const k of Object.keys(ran)) delete ran[k]
    await deploy(a, `workflow: wide
version: 1
nodes:
  start: { use: triggers/manual }
  loop: { use: flow/for-each, over: $.trigger.items, config: { parallel: 4 } }
  work: { use: code/counted, in: { n: $.item }, config: { as: work } }
edges:
  - start -> loop
  - loop -> work
`)
    const ids: string[] = []
    for (let i = 0; i < 2; i++) ids.push((await a.services.ingress.api(T, 'wide', { items: Array.from({ length: 12 }, (_, n) => n) })).runId)
    await Promise.all([a.worker.drain(), b.worker.drain()])
    for (const id of ids) {
      const view = (await a.services.runs.get(T, id))!
      expect(view.run.status).toBe('finished')
      expect((view.run.output as any).nodes.loop.items.map((i: any) => i.nodes.work.n)).toEqual(Array.from({ length: 12 }, (_, n) => n))
      expect(view.nodes.filter((n) => n.nodeId === 'work' && n.status === 'ok').map((n) => n.visit).sort((x, y) => x - y)).toEqual(Array.from({ length: 12 }, (_, n) => n + 1))
      expect(view.events.map((e) => e.seq)).toEqual(view.events.map((_, i) => i + 1))
    }
    expect(ran).toEqual({ work: 24 })
    expect((await a.queue.stats(RUN_QUEUE)).failed).toBeUndefined()
  })

  it('many runs through two workers: every run ends once, every box once', async () => {
    for (const k of Object.keys(ran)) delete ran[k]
    const ids: string[] = []
    for (let i = 0; i < 8; i++) ids.push((await a.services.ingress.api(T, 'race', { n: i })).runId)
    const workers = [a, b, a, b].map((p) => new Worker(p.queue, p.engine, { retryInMs: 0 }))
    await Promise.all(workers.map((w) => w.drain()))
    for (const w of workers) await w.drain()
    for (const r of (await a.services.runs.openReviews(T)).filter((r) => ids.includes(r.runId))) await a.services.runs.answerReview(T, r.id, { decision: 'approved', by: 'ann' })
    await Promise.all(workers.map((w) => w.drain()))
    for (const w of workers) await w.drain()
    const rows = await a.root.query('select status from runs where id = any($1::text[])', [ids])
    expect(rows.map((r) => r.status)).toEqual(Array(8).fill('finished'))
    expect(ran).toEqual({ before: 8, yes: 8 })
    expect((await a.queue.stats(RUN_QUEUE)).failed).toBeUndefined()
  })
})
