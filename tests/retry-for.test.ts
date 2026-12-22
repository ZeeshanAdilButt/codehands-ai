import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineComponent, parseDuration, parseWorkflowYaml } from '@ap/core'
import type { Platform } from '@ap/control-api'
import { compileWorkflow } from '@ap/runtime'
import { RUN_QUEUE, Worker } from '@ap/services'
import { basicLib, deploy, miniPlatform, runOnce, T } from './helpers.ts'

/** Fails its first `failTimes` tries and notes the idempotency key of every try, as an outside system would see it. */
const keysSeen: string[] = []
const keyed = defineComponent({
  kind: 'code',
  name: 'code/keyed',
  config: z.object({ failTimes: z.number().default(1) }),
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run({ input, config, ctx }) {
    keysSeen.push(ctx.idempotencyKey)
    if (ctx.attempt <= config.failTimes) throw new Error(`down ${ctx.attempt}`)
    return { n: input.n }
  },
})

/** Moves the next try of a waiting box to just now, as if its time had come (the queue starts the run then). */
const due = (p: Platform, runId: string) =>
  p.root.forTenant(T).query(`update events set data = jsonb_set(data, '{at}', to_jsonb(to_char((now() - interval '1 second') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))) where run_id = $1 and type = 'node.retry_scheduled'`, [runId])
const start = async (p: Platform, workflow: string, input: Record<string, unknown>) => {
  const { runId } = await p.engine.createRun({ tenantId: T, workflow, input, triggerKind: 'api' })
  await p.queue.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId }, dedupeKey: `start:${runId}` })
  return runId
}
const box = async (p: Platform, runId: string) => (await p.services.runs.get(T, runId))!.nodes.find((n) => n.nodeId === 'f')!
const readyRetries = (p: Platform) => p.root.forTenant(T).query(`select run_at from queue_messages where queue = $1 and status = 'ready' and dedupe_key like 'retry:%'`, [RUN_QUEUE])

const wf = (name: string, config: string) => `
workflow: ${name}
nodes:
  start: { use: triggers/manual }
  f: { use: code/flaky, config: { ${config} }, in: { n: $.trigger.n } }
edges:
  - start -> f
`

describe('retry_for: a box keeps trying while a system is down for a while', () => {
  it('reads durations as seconds or with s, m, h, d', () => {
    expect([parseDuration(30), parseDuration('30s'), parseDuration('10m'), parseDuration('2h'), parseDuration('1d'), parseDuration('1.5m')]).toEqual([30_000, 30_000, 600_000, 7_200_000, 86_400_000, 90_000])
    expect([parseDuration('soon'), parseDuration('0s'), parseDuration(-1), parseDuration('10 minutes')]).toEqual([undefined, undefined, undefined, undefined])
  })

  it('the compiler checks the settings in words', async () => {
    const p = await miniPlatform(basicLib)
    const errors = (config: string) => {
      try {
        compileWorkflow(parseWorkflowYaml(wf('x', config)), p.registry)
        return []
      } catch (e) {
        return (e as { errors: string[] }).errors
      }
    }
    expect(errors("retry_for: '10m', retry_every: '1m'")).toEqual([])
    expect(errors("retry_for: 'later'")).toEqual(['box "f": retry_for is a duration like 30s, 10m, 2h or 1d'])
    expect(errors("retry_for: '8d'")).toEqual(['box "f": retry_for is at most 7d'])
    expect(errors("retry_every: '1m'")).toEqual(['box "f": retry_every needs retry_for (how long to keep trying)'])
    expect(errors("retry_for: '1m', retry_every: '5m'")).toEqual(['box "f": retry_every (5m) is longer than retry_for (1m)'])
    await p.close()
  })

  it('waits in place between short rounds and goes on when the system is back', async () => {
    const p = await miniPlatform(basicLib)
    await deploy(p, wf('short', "failTimes: 2, tries: 1, retry_for: '30s', retry_every: 1"))
    const r = await runOnce(p, 'short', { n: 4 })
    expect(r.run.status).toBe('finished')
    expect(r.nodes.find((n) => n.nodeId === 'f')!.attempt).toBe(3)
    expect(r.events.filter((e) => e.type === 'node.retry_scheduled')).toHaveLength(2)
    await p.close()
  }, 20_000)

  it('a long wait lets the worker go: the run is queued for later and continues from its checkpoint', async () => {
    const p = await miniPlatform(basicLib)
    await deploy(p, wf('long', "failTimes: 2, tries: 1, retry_for: '1h', retry_every: '10m'"))
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'long', input: { n: 7 }, triggerKind: 'api' })
    await p.queue.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId }, dedupeKey: `start:${runId}` })
    const t0 = Date.now()
    await p.worker.drain()
    let r = (await p.services.runs.get(T, runId))!
    expect(r.run.status).toBe('queued')
    expect(r.nodes.find((n) => n.nodeId === 'f')).toMatchObject({ status: 'retrying', attempt: 1, error: 'boom 1' })
    const sched = r.events.find((e) => e.type === 'run.retry_scheduled')!
    const at = new Date((sched.data as { at: string }).at).getTime()
    expect(at - t0).toBeGreaterThanOrEqual(600_000 - 1000)
    // the next start waits in the queue until then: draining now does nothing
    const [msg] = await p.root.forTenant(T).query(`select run_at from queue_messages where queue = $1 and status = 'ready' and dedupe_key like 'retry:%'`, [RUN_QUEUE])
    expect(new Date(msg.run_at).getTime()).toBe(at)
    expect(await p.worker.drain()).toBe(0)
    // a pass before that time does not try early: it asks for the same time again
    expect(await p.engine.process(T, runId)).toMatchObject({ status: 'queued', retryAt: new Date(at) })
    expect(await box(p, runId)).toMatchObject({ status: 'retrying', attempt: 1 })
    // a pass at that time (as the queue makes it) tries again; the attempts keep counting across passes
    await due(p, runId)
    expect((await p.engine.process(T, runId)).status).toBe('queued')
    expect(await box(p, runId)).toMatchObject({ status: 'retrying', attempt: 2, error: 'boom 2' })
    await due(p, runId)
    expect((await p.engine.process(T, runId)).status).toBe('finished')
    r = (await p.services.runs.get(T, runId))!
    expect(r.nodes.find((n) => n.nodeId === 'f')).toMatchObject({ status: 'ok', attempt: 3 })
    expect(r.events.filter((e) => e.type === 'run.started')).toHaveLength(1)
    await p.close()
  })

  it('stops when retry_for is used up, and says so', async () => {
    const p = await miniPlatform(basicLib)
    await deploy(p, wf('over', "failTimes: 9, tries: 2, retry_for: '1h', retry_every: '10m'"))
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'over', input: { n: 1 }, triggerKind: 'api' })
    expect((await p.engine.process(T, runId)).status).toBe('queued')
    // the box first started more than an hour ago
    await p.root.forTenant(T).query(`update node_runs set started_at = now() - interval '2 hours' where run_id = $1 and node_id = 'f'`, [runId])
    await due(p, runId)
    expect((await p.engine.process(T, runId)).status).toBe('failed')
    const r = (await p.services.runs.get(T, runId))!
    expect(r.run.error).toBe('box "f" failed after 4 tries over 1h (retry_for): boom 4')
    await p.close()
  })

  it('a box without retry_for fails as before', async () => {
    const p = await miniPlatform(basicLib)
    await deploy(p, wf('plain', 'failTimes: 5, tries: 2'))
    const r = await runOnce(p, 'plain', { n: 1 })
    expect(r.run.error).toBe('box "f" failed after 2 tries: boom 2')
    expect(r.events.some((e) => e.type === 'node.retry_scheduled')).toBe(false)
    await p.close()
  })

  it('the idempotency key stays the same across tries and across a requeue, so an outside system sees one write', async () => {
    const p = await miniPlatform([...basicLib, keyed])
    await deploy(p, `
workflow: keyed
nodes:
  start: { use: triggers/manual }
  f: { use: code/keyed, config: { failTimes: 2, tries: 1, retry_for: '1h', retry_every: '10m' }, in: { n: $.trigger.n } }
edges:
  - start -> f
`)
    keysSeen.length = 0
    const runId = await start(p, 'keyed', { n: 3 })
    await p.worker.drain()
    await due(p, runId)
    expect((await p.engine.process(T, runId)).status).toBe('queued')
    await due(p, runId)
    expect((await p.engine.process(T, runId)).status).toBe('finished')
    // three tries over three passes of the run, one key
    expect(keysSeen).toHaveLength(3)
    expect(new Set(keysSeen).size).toBe(1)
    const key = keysSeen[0]
    // another run of the same workflow gets its own key
    keysSeen.length = 0
    await runOnce(p, 'keyed', { n: 4 })
    expect(keysSeen.length).toBeGreaterThan(0)
    expect(keysSeen[0]).not.toBe(key)
    await p.close()
  })

  it('a worker that dies after the pass, before the queue hears back: the next worker neither tries early nor queues a second start', async () => {
    const p = await miniPlatform(basicLib)
    await deploy(p, wf('dies-after', "failTimes: 1, tries: 1, retry_for: '1h', retry_every: '10m'"))
    const runId = await start(p, 'dies-after', { n: 5 })
    // worker A takes the message and runs the pass, then dies before it queues the next start or completes the message
    const msg = (await p.queue.claim(RUN_QUEUE, { workerId: 'a' }))!
    const first = await p.engine.process(T, runId)
    expect(first.status).toBe('queued')
    // its message goes stale, and worker B gets it again
    await p.root.forTenant(T).query(`update queue_messages set locked_at = now() - interval '1 hour' where id = $1`, [msg.id])
    const b = new Worker(p.queue, p.engine, { workerId: 'b', retryInMs: 0 })
    expect(await b.drain()).toBe(1)
    // no early try, the same time asked for, one start waiting for it
    expect(await box(p, runId)).toMatchObject({ status: 'retrying', attempt: 1 })
    const waiting = await readyRetries(p)
    expect(waiting).toHaveLength(1)
    expect(new Date(waiting[0].run_at).getTime()).toBe(first.retryAt!.getTime())
    // had A queued the start before it died, B's start for the same time is the same message
    await p.queue.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId }, runAt: first.retryAt, dedupeKey: `retry:${runId}:${first.retryAt!.toISOString()}` })
    expect(await readyRetries(p)).toHaveLength(1)
    // at that time any worker carries on from the checkpoint and finishes
    await due(p, runId)
    expect((await p.engine.process(T, runId)).status).toBe('finished')
    expect(await box(p, runId)).toMatchObject({ status: 'ok', attempt: 2 })
    await p.close()
  })

  it('a worker that dies in the middle of a round: the next pass keeps the count and the retry_for window, it does not start a new one', async () => {
    const p = await miniPlatform(basicLib)
    await deploy(p, wf('dies-mid', "failTimes: 9, tries: 1, retry_for: '1h', retry_every: '10m'"))
    const runId = await start(p, 'dies-mid', { n: 6 })
    await p.worker.drain()
    expect(await box(p, runId)).toMatchObject({ status: 'retrying', attempt: 1 })
    // the next pass began (the box is marked running, its count kept) and the worker died during the try
    await due(p, runId)
    const db = p.root.forTenant(T)
    await db.query(`update node_runs set status = 'running' where run_id = $1 and node_id = 'f'`, [runId])
    await db.query(`update runs set status = 'running' where id = $1`, [runId])
    // still inside the window: the attempts carry on from 1
    expect((await p.engine.process(T, runId)).status).toBe('queued')
    expect(await box(p, runId)).toMatchObject({ status: 'retrying', attempt: 2 })
    // the box first started two hours ago: a crash in this pass must not give it a fresh hour
    await due(p, runId)
    await db.query(`update node_runs set status = 'running', started_at = now() - interval '2 hours' where run_id = $1 and node_id = 'f'`, [runId])
    await db.query(`update runs set status = 'running' where id = $1`, [runId])
    expect((await p.engine.process(T, runId)).status).toBe('failed')
    expect((await p.services.runs.get(T, runId))!.run.error).toBe('box "f" failed after 3 tries over 1h (retry_for): boom 3')
    await p.close()
  })

  it('a long wait holds no worker: a worker that stops during the wait is not needed, another one carries on at the time', async () => {
    const p = await miniPlatform(basicLib)
    await deploy(p, wf('handover', "failTimes: 1, tries: 1, retry_for: '1h', retry_every: '10m'"))
    const runId = await start(p, 'handover', { n: 8 })
    const a = new Worker(p.queue, p.engine, { workerId: 'a', retryInMs: 0 })
    expect(await a.drain()).toBe(1)
    // nothing is locked by worker A while the run waits: the next start is a plain message in the queue
    expect(await p.root.forTenant(T).query(`select id from queue_messages where queue = $1 and status = 'active'`, [RUN_QUEUE])).toHaveLength(0)
    // A is gone; at the time, worker B picks the start up
    await p.root.forTenant(T).query(`update queue_messages set run_at = now() - interval '1 second' where queue = $1 and status = 'ready'`, [RUN_QUEUE])
    await due(p, runId)
    const b = new Worker(p.queue, p.engine, { workerId: 'b', retryInMs: 0 })
    expect(await b.drain()).toBe(1)
    expect((await p.services.runs.get(T, runId))!.run.status).toBe('finished')
    expect(await box(p, runId)).toMatchObject({ status: 'ok', attempt: 2 })
    await p.close()
  })
})
