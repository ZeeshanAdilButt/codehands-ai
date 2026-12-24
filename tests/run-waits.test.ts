import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { ComponentRegistry, parseWorkflowYaml } from '@ap/core'
import { defineComponent } from '@ap/components'
import { analyzeWorkflow } from '@ap/runtime'
import type { Platform, PlatformOptions } from '@ap/control-api'
import wait from '../packages/components/src/flow/wait.ts'
import person from '../packages/components/src/reviews/person.ts'
import forEach from '../packages/components/src/flow/for-each.ts'
import { deploy, double, manual, miniPlatform, T } from './helpers.ts'

const DAY = 86_400_000
const YAML = `workflow: w
nodes:
  start: { use: triggers/manual }
  hold: { use: flow/wait, config: { for: 30d } }
  ask: { use: reviews/person, in: { data: $.trigger } }
  twice: { use: code/double, in: { n: $.trigger.n } }
edges:
  - start -> hold
  - hold -> ask
  - ask.approved -> twice
`

let p: Platform
let now = 0
afterEach(async () => { await p?.close(); p = undefined as never })

async function setUp(yaml = YAML, o: PlatformOptions = {}) {
  now = Date.now()
  p = await miniPlatform([manual, double, wait, person, forEach], { clock: { now: () => new Date(now) }, ...o })
  await deploy(p, yaml)
  return p.root.forTenant(T)
}
const start = async () => (await p.engine.createRun({ tenantId: T, workflow: 'w', input: { n: 2 }, triggerKind: 'api' })).runId
const view = async (id: string) => (await p.services.runs.get(T, id))!
const holdOf = (runId: string) => `wait_${runId}_hold_1`

describe('a run that waits for a time', () => {
  it('lets go for 30 days, says until when, and goes on by itself', async () => {
    await setUp()
    const id = await start()
    expect(await p.engine.process(T, id)).toEqual({ status: 'waiting' })
    const v = await view(id)
    expect(v.waitingFor).toMatchObject({ nodeId: 'hold', kind: 'time', until: new Date(new Date(v.waitingFor!.until!).getTime()).toISOString() })
    expect(new Date(v.waitingFor!.until!).getTime()).toBeGreaterThanOrEqual(now + 30 * DAY - 1000)
    expect(await p.services.waits.expire(T)).toEqual({ ended: 0 })
    now += 31 * DAY
    expect(await p.services.waits.expire(T)).toEqual({ ended: 1 })
    expect(await p.services.waits.expire(T)).toEqual({ ended: 0 })
    await p.worker.drain()
    expect((await view(id)).waitingFor).toMatchObject({ nodeId: 'ask', kind: 'person' })
  })

  it('goes on at once when the date is past, and fails with a clear reason when it is no date', async () => {
    const text = defineComponent({ kind: 'trigger', name: 'triggers/text', config: z.object({}), input: z.object({ d: z.string() }), output: z.object({ d: z.string() }), run: async ({ input }) => input })
    p = await miniPlatform([text, wait])
    await deploy(p, `workflow: w\nnodes:\n  start: { use: triggers/text }\n  hold: { use: flow/wait, in: { until: $.trigger.d } }\nedges:\n  - start -> hold\n`)
    const run = async (d: string) => {
      const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'w', input: { d }, triggerKind: 'api' })
      await p.engine.process(T, runId)
      return (await view(runId)).run
    }
    expect((await run('2020-01-01')).status).toBe('finished')
    const bad = await run('next week')
    expect(bad.status).toBe('failed')
    expect(bad.error).toContain('is not a date')
  })
})

describe('a stop at the wrong moment', () => {
  it('a wait that ended before the run was marked as waiting is not missed', async () => {
    const db = await setUp()
    const id = await start()
    // the row is written, the wait is over, and the process died before it could pause
    await db.query(`insert into run_waits (tenant_id, id, run_id, node_id, visit, kind, due_at, state, ended_at) values ($1,$2,$3,'hold',1,'time',now(),'expired',now())`, [T, holdOf(id), id])
    await p.engine.process(T, id)
    expect((await view(id)).waitingFor).toMatchObject({ nodeId: 'ask' })
  })

  it('the deadline is the one of the first time, however often the box starts again', async () => {
    await setUp()
    const id = await start()
    await p.engine.process(T, id)
    const until = (await view(id)).waitingFor!.until
    now += 3 * DAY
    expect(await p.engine.process(T, id, undefined, { waitId: holdOf(id) })).toEqual({ status: 'waiting' })
    expect((await view(id)).waitingFor!.until).toBe(until)
  })

  it('the sweep wakes a run whose wait is over and that has no message, and leaves an open wait alone', async () => {
    const db = await setUp()
    const [over, open] = [await start(), await start()]
    for (const id of [over, open]) await p.engine.process(T, id)
    await db.query(`update runs set created_at = now() - interval '40 days' where id = any($1::text[])`, [[over, open]])
    await db.query(`update run_waits set created_at = now() - interval '40 days' where run_id = any($1::text[])`, [[over, open]])
    await db.query(`update run_waits set state = 'expired', ended_at = now() - interval '10 minutes' where run_id = $1`, [over])
    expect(await p.services.recovery.sweep(T)).toEqual({ requeued: 1, failed: 0 })
    await p.worker.drain()
    expect((await view(over)).waitingFor).toMatchObject({ nodeId: 'ask' })
    expect((await view(open)).waitingFor).toMatchObject({ nodeId: 'hold' })
    expect((await view(open)).run.status).toBe('waiting')
  })

  it('a wake-up that comes twice, or late, does nothing to the next wait', async () => {
    await setUp()
    const id = await start()
    await p.engine.process(T, id)
    now += 31 * DAY
    await p.services.waits.expire(T)
    await p.worker.drain()
    expect(await p.engine.process(T, id, undefined, { waitId: holdOf(id) })).toEqual({ status: 'waiting' })
    const v = await view(id)
    expect(v.waitingFor).toMatchObject({ nodeId: 'ask', kind: 'person' })
    expect(v.reviews.map((r) => r.status)).toEqual(['asked'])
    expect(v.events.filter((e) => e.type === 'wait.ended')).toHaveLength(1)
  })
})

describe('the end of a run ends its waits', () => {
  it('cancel closes the wait, and its deadline wakes nobody', async () => {
    const db = await setUp()
    const id = await start()
    await p.engine.process(T, id)
    await p.services.runs.cancel(T, id)
    now += 31 * DAY
    expect(await p.services.waits.expire(T)).toEqual({ ended: 0 })
    expect((await db.query('select state from run_waits where run_id = $1', [id]))[0]!.state).toBe('closed')
    expect((await view(id)).run.status).toBe('cancelled')
  })

  it('a failed run closes its question too', async () => {
    const db = await setUp()
    const id = await start()
    await p.engine.process(T, id)
    now += 31 * DAY
    await p.services.waits.expire(T)
    await p.worker.drain()
    await p.engine.markFailed(T, id, 'given up')
    expect((await db.query('select status from reviews where run_id = $1', [id]))[0]!.status).toBe('cancelled')
    expect((await db.query(`select count(*)::int as n from run_waits where run_id = $1 and state = 'open'`, [id]))[0]!.n).toBe(0)
  })
})

it('a replay reads the end of the wait from the record and writes no wait', async () => {
  const db = await setUp()
  const id = await start()
  await p.engine.process(T, id)
  now += 31 * DAY
  await p.services.waits.expire(T)
  await p.worker.drain()
  const [review] = await db.query('select id from reviews where run_id = $1', [id])
  await p.services.runs.answerReview(T, review!.id, { decision: 'approved', by: 'Lina' })
  await p.worker.drain()
  const again = await p.engine.replay({ tenantId: T, sourceRunId: id })
  expect(again.status).toBe('finished')
  expect(await db.query('select id from run_waits where run_id = $1', [again.runId])).toEqual([])
})

it('the trace counts the time as waiting', async () => {
  await setUp()
  const id = await start()
  await p.engine.process(T, id)
  const t = (await p.services.runs.trace(T, id))!
  const box = t.root.children.find((s) => s.node === 'hold')!
  expect(box.state).toBe('waiting')
  expect(box.children).toEqual([expect.objectContaining({ kind: 'pause', state: 'waiting', end: null, waitFor: expect.objectContaining({ kind: 'time' }) })])
})

describe('the compiler', () => {
  const errors = (yaml: string, registry: ComponentRegistry) => analyzeWorkflow(parseWorkflowYaml(yaml), registry).errors.join('\n')
  const lib = () => { const r = new ComponentRegistry(); for (const c of [manual, wait, forEach]) r.register(c); return r }

  it('wants one of "for" and "until", and a length it knows', () => {
    const y = (box: string) => `workflow: w\nnodes:\n  start: { use: triggers/manual }\n  hold: { use: flow/wait${box} }\nedges:\n  - start -> hold\n`
    expect(errors(y(''), lib())).toContain('needs either')
    expect(errors(y(', config: { for: soon }'), lib())).toContain('is a duration')
    expect(errors(y(', config: { for: 2h }'), lib())).toBe('')
  })

  it('refuses a wait where items run at once', () => {
    const y = (n: number) => `workflow: w\nnodes:\n  start: { use: triggers/manual }\n  all: { use: flow/for-each, over: $.trigger.items, config: { parallel: ${n} } }\n  hold: { use: flow/wait, config: { for: 2h } }\nedges:\n  - start -> all\n  - all -> hold\n`
    expect(errors(y(2), lib())).toContain('because it waits')
    expect(errors(y(1), lib())).toBe('')
  })

  it("refuses a client's own box of the kind", () => {
    const own = { ...wait, name: 'flow/my-wait' }
    const y = `workflow: w\nnodes:\n  start: { use: triggers/manual }\n  hold: { use: flow/my-wait, config: { for: 2h } }\nedges:\n  - start -> hold\n`
    expect(errors(y, lib().with([own]))).toContain("only the platform's own boxes can be")
  })
})
