import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { createPlatform, type Platform } from '@ap/control-api'
import type { ModelProvider } from '@ap/ports'
import { T, runOnce } from './helpers.ts'

const WF = `
workflow: answer
nodes:
  start: { use: triggers/question }
  find: { use: code/search-knowledge, config: { base: help }, in: { question: $.trigger.question }, tries: 1 }
edges:
  - start -> find
`
const question = defineComponent({
  kind: 'trigger', name: 'triggers/question', config: z.object({}), input: z.object({ question: z.string() }), output: z.object({ question: z.string() }),
  async run({ input }) { return input },
})
let p: Platform
let asked = 0
let answer: unknown
/** A model with a price, which plays what a test tells it to. */
const sorter: ModelProvider = {
  name: 'sorter', supports: (m) => m === 'sorter',
  generate: async (r) => { asked++; return { text: JSON.stringify(answer), json: answer, model: r.model, provider: 'sorter', tokensIn: 900, tokensOut: 100, costUsd: 0.02 } },
}
const found = (v: Awaited<ReturnType<typeof runOnce>>) => v.nodes.find((n: any) => n.nodeId === 'find')! as any
const row = async (sql: string, id: string) => (await p.root.forTenant(T).query(sql, [id]))[0]!

beforeAll(async () => {
  p = await createPlatform({ components: [question], extraProviders: [sorter], worker: { retryInMs: 0 } })
  await p.services.admin.ensureTenant(T)
  await p.knowledge.create(T, { title: 'Help' }, 'me')
  await p.knowledge.add(T, 'help', { title: 'Card', data: 'The refund of a card fee takes 5 days.' }, 'me')
  await p.knowledge.add(T, 'help', { title: 'Loan', data: 'The refund of a loan fee takes 9 days.' }, 'me')
  await p.knowledge.configure(T, 'help', { settings: { search: { rerank: 'sorter' } } }, 'me')
  await p.deployWorkflow(T, WF)
})
afterAll(() => p.close())

describe('a run whose search a model sorts again', () => {
  it('pays for the call, keeps it in its record, and a replay asks no model', async () => {
    answer = { none: false, order: ['loan', 'card'] }
    const v = await runOnce(p, 'answer', { question: 'refund fee' })
    expect(v.run.status).toBe('finished')
    expect(found(v).output).toMatchObject({ found: true, passages: [{ id: 'loan' }, { id: 'card' }], sorted: { model: 'sorter', read: 2, chosen: 2 } })
    expect(v.events.filter((e) => e.type === 'call.model').map((e) => [e.nodeId, e.data.name, e.data.costUsd])).toEqual([['find', 'sorter', 0.02]])
    expect(Number((await row(`select cost_usd from node_runs where run_id = $1 and node_id = 'find'`, v.run.id)).cost_usd)).toBeCloseTo(0.02, 10)
    expect(Number((await row('select cost_usd from runs where id = $1', v.run.id)).cost_usd)).toBeCloseTo(0.02, 10)
    expect(asked).toBe(1)

    // the documents and the model say something else now; the replay works with what the run had
    answer = { none: true, order: [] }
    await p.knowledge.change(T, 'help', 'loan', { enabled: false }, 'me')
    const again = await p.engine.replay({ tenantId: T, sourceRunId: v.run.id })
    await p.knowledge.change(T, 'help', 'loan', { enabled: true }, 'me')
    expect(again.status).toBe('finished')
    const r = (await p.services.runs.get(T, again.runId))!
    expect(found(r).output).toEqual(found(v).output)
    expect(r.events.filter((e) => e.type === 'call.model')).toEqual([])
    expect(asked).toBe(1)
  })
  it('hands over nothing when the model says that none answers, so that a decision can send it to a person', async () => {
    answer = { none: true, order: [] }
    const v = await runOnce(p, 'answer', { question: 'refund fee of something else' })
    expect(found(v).output).toMatchObject({ found: false, passages: [], warnings: [expect.stringMatching(/none of them answers/)] })
  })
  it('goes on with the order of the search when the answer is nonsense, and the run says so', async () => {
    answer = { winner: 0 }
    const v = await runOnce(p, 'answer', { question: 'refund fee please' })
    expect(v.run.status).toBe('finished')
    expect(found(v).output).toMatchObject({ found: true, warnings: [expect.stringMatching(/^Not sorted again by sorter/)] })
  })
  it('stops at the limit of the run, as any other call of a box does', async () => {
    answer = { none: false, order: ['loan'] }
    await p.services.budgets.set(T, 'run', { scopeRef: 'answer', maxCostUsd: 0.01 })
    const v = await runOnce(p, 'answer', { question: 'refund fee today' })
    await p.services.budgets.set(T, 'run', { scopeRef: 'answer' })
    expect(v.run).toMatchObject({ status: 'failed', error: expect.stringMatching(/over the run limit/) })
  })
  it('counts a question tried on the screen for the day, and stops at the limit of the day', async () => {
    const before = await p.services.budgets.usageToday(T)
    await p.knowledge.search(T, 'help', 'refund fee')
    expect((await p.services.budgets.usageToday(T)).costUsd - before.costUsd).toBeCloseTo(0.02, 10)
    await p.services.budgets.set(T, 'tenant-day', { maxCostUsd: 0.01 })
    await expect(p.knowledge.search(T, 'help', 'refund fee')).rejects.toThrow(/daily limit/)
  })
})
