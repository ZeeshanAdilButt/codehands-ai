import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { ComponentRegistry, parseWorkflowYaml } from '@ap/core'
import { defineComponent } from '@ap/components'
import { analyzeWorkflow } from '@ap/runtime'
import type { Platform } from '@ap/control-api'
import person from '../packages/components/src/reviews/person.ts'
import runWorkflow from '../packages/components/src/flow/run-workflow.ts'
import { deploy, double, manual, miniPlatform, T } from './helpers.ts'

const LEAD = `workflow: lead
nodes:
  start: { use: triggers/manual }
  price: { use: flow/run-workflow, config: { workflow: helper }, in: { n: $.trigger.n } }
  use_it: { use: code/double, in: { n: $.nodes.price.output.nodes.twice.n } }
  sorry: { use: code/say, in: { text: $.nodes.price.error } }
edges:
  - start -> price
  - price.finished -> use_it
  - price.failed -> sorry
`
const HELPER = `workflow: helper
nodes:
  start: { use: triggers/manual }
  twice: { use: code/double, in: { n: $.trigger.n } }
edges:
  - start -> twice
`
const ASKS = `workflow: helper
nodes:
  start: { use: triggers/manual }
  ask: { use: reviews/person, in: { data: $.trigger } }
  twice: { use: code/double, in: { n: $.trigger.n } }
edges:
  - start -> ask
  - ask.approved -> twice
`
const say = defineComponent({ kind: 'code', name: 'code/say', config: z.object({}), input: z.object({ text: z.string() }), output: z.object({ text: z.string() }), run: async ({ input }) => input })
const broken = defineComponent({ kind: 'code', name: 'code/broken', config: z.object({}), input: z.object({ n: z.number() }), output: z.object({ n: z.number() }), run: async () => { throw new Error('no such product') } })

let p: Platform
afterEach(async () => { await p?.close(); p = undefined as never })
async function setUp(...yaml: string[]) {
  p = await miniPlatform([manual, double, say, broken, person, runWorkflow])
  for (const y of yaml) await deploy(p, y)
}
const start = async (workflow = 'lead') => {
  const { runId } = await p.services.ingress.accept({ tenantId: T, workflow, kind: 'api', payload: { n: 2 }, dedupeKey: `t-${Math.random()}` })
  await p.worker.drain()
  return runId
}
const view = async (id: string) => (await p.services.runs.get(T, id))!
const nodes = async (id: string) => ((await view(id)).run.output as any)?.nodes
const db = () => p.root.forTenant(T)

describe('a workflow that starts another one', () => {
  it('goes on with its result, and each shows the other', async () => {
    await setUp(LEAD, HELPER)
    const id = await start()
    const v = await view(id)
    expect(v.run.status).toBe('finished')
    expect((await nodes(id)).use_it).toEqual({ n: 8 })
    expect(v.called).toEqual([expect.objectContaining({ workflow: 'helper', status: 'finished', nodeId: 'price', visit: 1, waits: true })])
    const child = await view(v.called[0]!.id)
    expect(child.caller).toMatchObject({ id, workflow: 'lead' })
    expect(child.run).toMatchObject({ trigger: 'workflow', parentRunId: null, mode: 'live' })
  })

  it('waits as long as the other one waits for a person, and holds no worker', async () => {
    await setUp(LEAD, ASKS)
    const id = await start()
    const v = await view(id)
    expect(v.waitingFor).toMatchObject({ kind: 'child', nodeId: 'price' })
    await p.services.runs.answerReview(T, (await view(v.called[0]!.id)).reviews[0]!.id, { decision: 'approved' })
    await p.worker.drain()
    expect((await nodes(id)).use_it).toEqual({ n: 8 })
  })

  it('leaves by failed when the other one fails, is cancelled or does not exist', async () => {
    await setUp(LEAD, HELPER.replace('code/double', 'code/broken'))
    expect((await nodes(await start())).sorry.text).toContain('no such product')
    await deploy(p, ASKS)
    const id = await start()
    await p.services.runs.cancel(T, (await view(id)).called[0]!.id)
    await p.worker.drain()
    expect((await nodes(id)).sorry).toEqual({ text: 'it was cancelled' })
    await deploy(p, LEAD.replace('workflow: helper', 'workflow: nobody'))
    expect((await nodes(await start())).sorry.text).toContain('no deployment')
  })

  it('takes what it waits for with it when it is cancelled', async () => {
    await setUp(LEAD, ASKS)
    const id = await start()
    const child = (await view(id)).called[0]!.id
    expect(await p.services.runs.cancel(T, id)).toBe(true)
    await p.worker.drain()
    const c = await view(child)
    expect([c.run.status, c.reviews[0]!.status]).toEqual(['cancelled', 'cancelled'])
    expect((await view(id)).run.status).toBe('cancelled')
  })

  it('only starts it with wait: false', async () => {
    await setUp(LEAD.replace('config: { workflow: helper }', 'config: { workflow: helper, wait: false }').replace(/  use_it.*\n  sorry.*\n/, '').replace(/  - price\..*\n/g, ''), ASKS)
    const id = await start()
    const v = await view(id)
    expect(v.run.status).toBe('finished')
    expect(v.called[0]).toMatchObject({ status: 'waiting', waits: false })
    expect((await nodes(id)).price).toEqual({ runId: v.called[0]!.id })
  })

  it('refuses a circle and a fourth level', async () => {
    const chain = (name: string, next: string) => LEAD.replace('workflow: lead', `workflow: ${name}`).replace('workflow: helper', `workflow: ${next}`)
    await setUp(chain('lead', 'b'), chain('b', 'lead'))
    let v = await view((await view(await start())).called[0]!.id)
    expect(v.run.error).toContain('round in a circle: lead > b > lead')
    await deploy(p, chain('b', 'c'))
    await deploy(p, chain('c', 'd'))
    v = await view((await view((await view(await start())).called[0]!.id)).called[0]!.id)
    expect(v.run.error).toContain('lead > b > c > d')
    expect(await db().query(`select 1 from runs where workflow = 'd'`)).toEqual([])
  })

  it('starts it once, however often the box starts again', async () => {
    await setUp(LEAD, ASKS)
    const id = await start()
    for (let i = 0; i < 3; i++) await p.engine.process(T, id)
    expect((await view(id)).called).toHaveLength(1)
    expect((await view(id)).run.status).toBe('waiting')
  })

  it('is repaired when a stop left one of the two behind', async () => {
    await setUp(LEAD, ASKS)
    const [told, orphan] = [await start(), await start()]
    const child = async (id: string) => (await view(id)).called[0]!.id
    // the other one is over, and its caller was never told
    await db().query(`update runs set status = 'failed', error = 'gone', finished_at = now() - interval '1 hour' where id = $1`, [await child(told)])
    // the caller is over, and the other one still waits
    await db().query(`update runs set status = 'cancelled', finished_at = now() where id = $1`, [orphan])
    expect((await p.services.recovery.sweep(T)).requeued).toBe(1)
    await p.worker.drain()
    expect((await nodes(told)).sorry).toEqual({ text: 'gone' })
    expect((await view(await child(orphan))).run.status).toBe('cancelled')
  })

  it('counts what the other one spent for its own limit, and gives it no more than is left', async () => {
    await setUp(LEAD, HELPER)
    await p.services.budgets.set(T, 'run', { maxCostUsd: 1 })
    const id = await start()
    const [child] = await db().query('select id, meta from runs where caller_run_id = $1', [id])
    expect(child!.meta.left.costUsd).toBeCloseTo(1)
    await deploy(p, ASKS)
    const second = await start()
    const c = (await view(second)).called[0]!.id
    await db().query('update runs set cost_usd = 2 where id = $1', [c])
    await p.services.runs.cancel(T, c)
    await p.worker.drain()
    expect((await view(second)).run).toMatchObject({ status: 'failed' })
    expect((await view(second)).run.error).toContain('over the run limit')
  })

  it('starts nothing in a replay', async () => {
    await setUp(LEAD, HELPER)
    const id = await start()
    const { runId } = await p.engine.replay({ tenantId: T, sourceRunId: id })
    expect((await nodes(runId)).use_it).toEqual({ n: 8 })
    expect(await db().query(`select 1 from runs where workflow = 'helper'`)).toHaveLength(1)
  })

  it('gives the id of the run it only started in a replay too', async () => {
    await setUp('workflow: lead\nnodes:\n  start: { use: triggers/manual }\n  price: { use: flow/run-workflow, config: { workflow: helper, wait: false }, in: { n: $.trigger.n } }\n  after: { use: code/say, in: { text: $.nodes.price.runId } }\nedges:\n  - start -> price\n  - price -> after\n', HELPER)
    const id = await start()
    const { runId } = await p.engine.replay({ tenantId: T, sourceRunId: id })
    expect((await nodes(runId)).after).toEqual({ text: (await view(id)).called[0]!.id })
    expect(await db().query(`select 1 from runs where workflow = 'helper'`)).toHaveLength(1)
  })

  it('never reaches a workflow of another workspace', async () => {
    await setUp(LEAD)
    await p.services.admin.ensureTenant('t2')
    await deploy(p, HELPER, 't2')
    expect((await nodes(await start())).sorry.text).toContain('no deployment')
    expect(await p.root.forTenant('t2').query('select 1 from runs')).toEqual([])
  })
})

it('its two exits have to lead somewhere', () => {
  const registry = new ComponentRegistry()
  for (const c of [manual, double, say, runWorkflow]) registry.register(c)
  const errors = (yaml: string) => analyzeWorkflow(parseWorkflowYaml(yaml), registry).errors.join('\n')
  expect(errors(LEAD)).toBe('')
  // settings that are missing or wrong are an error of the workflow, and do not stop the check
  expect(errors(LEAD.replace(' config: { workflow: helper },', ''))).toContain('price')
  expect(errors(LEAD.replace('workflow: helper }', 'workflow: helper, wait: maybe }'))).toContain('price')
  expect(errors(LEAD.replace('  - price.failed -> sorry\n', ''))).toContain('its exit "failed" has to lead somewhere')
})
