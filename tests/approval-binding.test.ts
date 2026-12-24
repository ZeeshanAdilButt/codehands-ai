import { afterEach, beforeEach, expect, it } from 'vitest'
import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent } from '@ap/components'
import type { Platform } from '@ap/control-api'
import person from '../packages/components/src/reviews/person.ts'
import forEach from '../packages/components/src/flow/for-each.ts'
import { deploy, miniPlatform, T } from './helpers.ts'

interface Order { total: number; ask: boolean; bump?: boolean; email?: string }
const orders = defineComponent({ kind: 'trigger', name: 'triggers/orders', config: z.object({}), input: z.object({ orders: z.array(z.any()) }), output: z.object({ orders: z.array(z.any()) }), run: async ({ input }) => input })
const kind = defineComponent({ kind: 'route', name: 'routes/ask-or-not', config: z.object({}), ports: ['ask', 'skip'], input: z.object({ o: z.any() }), output: z.object({}), run: async ({ input }) => exit(input.o.ask ? 'ask' : 'skip', {}) })
const bump = defineComponent({ kind: 'code', name: 'code/bump', config: z.object({}), input: z.object({ o: z.any() }), output: z.any(), run: async ({ input }) => (input.o.bump ? { ...input.o, total: input.o.total + 1 } : input.o) })
let sent: Order[] = []
// `extra` has a default, so the parsed input is never what was mapped
const send = defineComponent({ kind: 'action', name: 'actions/send', config: z.object({}), input: z.object({ order: z.any(), extra: z.string().default('x') }), output: z.object({ ok: z.boolean() }), run: async ({ input, ctx }) => { if (!ctx.dryRun) sent.push(input.order); return { ok: true } } })

const BLOCKED = 'Large orders need approval. This was changed after it was approved, or it was never approved.'
let p: Platform
beforeEach(async () => {
  sent = []
  p = await miniPlatform([orders, kind, bump, send, person, forEach])
  await p.services.policy.set(T, 'w', { id: 'big', component: 'actions/*', when: { path: 'order.total', gt: 100 }, then: 'review', message: 'Large orders need approval.' })
  await deploy(p, `workflow: w
nodes:
  start: { use: triggers/orders }
  all: { use: flow/for-each, over: $.trigger.orders }
  kind: { use: routes/ask-or-not, in: { o: $.item } }
  desk: { use: reviews/person, in: { data: $.item } }
  bump: { use: code/bump, in: { o: { first: [$.nodes.desk.data, $.item] } } }
  send: { use: actions/send, in: { order: $.nodes.bump } }
edges:
  - start -> all
  - all -> kind
  - kind.ask -> desk
  - kind.skip -> bump
  - desk.approved -> bump
  - bump -> send
`)
})
afterEach(async () => { await p.close() })

/** Runs the orders, a person says yes to every question, and gives back how it ended. */
async function run(list: Order[], changes?: Record<string, unknown>) {
  const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'w', input: { orders: list }, triggerKind: 'api' })
  await p.engine.process(T, runId)
  for (;;) {
    const [open] = await p.root.forTenant(T).query(`select id from reviews where run_id = $1 and status = 'asked'`, [runId])
    if (!open) return (await p.services.runs.get(T, runId))!
    await p.services.runs.answerReview(T, open.id, { decision: 'approved', by: 'Lina', ...(changes ? { changes } : {}) })
    await p.worker.drain()
  }
}

it('lets an approved order through, also with a hidden value in it, and says who approved', async () => {
  const v = await run([{ total: 500, ask: true, email: 'jo@example.com' }])
  expect(v.run.status).toBe('finished')
  expect(sent).toEqual([{ total: 500, ask: true, email: 'jo@example.com' }])
  const step = (await p.services.runs.step(T, v.run.id, 'send', 1))!
  expect(step.approvals).toEqual([{ reviewId: `rev_${v.run.id}_desk_1`, by: 'Lina', at: expect.any(String) }])
})

it('counts a correction as part of what was approved', async () => {
  expect((await run([{ total: 500, ask: true }], { total: 600 })).run.status).toBe('finished')
  expect(sent[0]!.total).toBe(600)
})

it('a yes for the first order does not let an equal second one through', async () => {
  const v = await run([{ total: 500, ask: true }, { total: 500, ask: false }])
  expect(v.run).toMatchObject({ status: 'failed', error: BLOCKED })
  expect(sent).toHaveLength(1)
})

it('data changed after the yes is blocked', async () => {
  expect((await run([{ total: 500, ask: true, bump: true }])).run).toMatchObject({ status: 'failed', error: BLOCKED })
  expect(sent).toEqual([])
})

it('says only the rule when nobody was asked', async () => {
  expect((await run([{ total: 500, ask: false }])).run.error).toBe('Large orders need approval.')
})

it('a review answered before there were fingerprints counts as it did', async () => {
  const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'w', input: { orders: [{ total: 500, ask: false }] }, triggerKind: 'api' })
  await p.root.forTenant(T).query(`insert into reviews (id, tenant_id, run_id, node_id, workflow, status, answer, answered_by, answered_at) values ('old',$1,$2,'desk','w','answered','{"decision":"approved"}'::jsonb,'Lina',now())`, [T, runId])
  await p.engine.process(T, runId)
  expect((await p.services.runs.get(T, runId))!.run.status).toBe('finished')
})

it('a replay goes on without an approval and says so', async () => {
  const v = await run([{ total: 500, ask: true }])
  const again = await p.engine.replay({ tenantId: T, sourceRunId: v.run.id })
  expect(again.status).toBe('finished')
  const events = (await p.services.runs.get(T, again.runId))!.events.filter((e) => e.type === 'policy.checked')
  expect(events.map((e) => e.data.replayed)).toEqual([true])
  expect(sent).toHaveLength(1)
})
