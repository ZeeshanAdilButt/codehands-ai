import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { parseClientTables } from '@ap/core'
import { assistantPrompts, defineComponent, tools } from '@ap/components'
import { createPlatform, type Platform } from '@ap/control-api'
import type { AssistantReply, ModelProvider, ModelRequest, Tool } from '@ap/ports'
import { T, runOnce } from './helpers.ts'

/**
 * The assistant box in deployed workflows, on a real platform: real documents, a real table, the prompt store, the run
 * record and its replay. Only the model is a stand-in that plays what a test tells it to.
 */
const CHAT = `
workflow: assistant-help
nodes:
  start: { use: triggers/chat }
  answer:
    use: agents/assistant
    in: { message: $.trigger.message, history: $.trigger.history, settings: $.trigger.settings, misses: $.trigger.misses }
edges:
  - start -> answer
`
/** No chat: a question comes in some other way, and the settings are written in the workflow. */
const PLAIN = `
workflow: faq
nodes:
  start: { use: triggers/question }
  answer:
    use: agents/assistant
    config:
      model: script
      assistant: { knowledge: [help], handover: { topics: [complaints], message: A colleague will answer. } }
    in: { message: $.trigger.question }
  person: { use: decisions/rules, config: { rules: ["data.handover exists"] }, in: { data: $.nodes.answer } }
edges:
  - start -> answer
  - answer -> person
`
const question = defineComponent({
  kind: 'trigger', name: 'triggers/question', config: z.object({}), input: z.object({ question: z.string() }), output: z.object({ question: z.string() }),
  async run({ input }) { return input },
})
const ORDERS = `
tables:
  orders:
    columns: { order_no: text, status: text }
    key: [order_no]
`

let p: Platform
let asked = 0
let play: (req: ModelRequest, n: number) => unknown = () => ({})
const script: ModelProvider = {
  name: 'script', supports: (m) => m === 'script',
  generate: async (r) => {
    const json = play(r, ++asked)
    return { text: JSON.stringify(json), json, model: r.model, provider: 'script', tokensIn: 400, tokensOut: 40, costUsd: 0.01 }
  },
}
/** The knowledge service of this branch cannot list yet: the real tool, with a reader that can. */
const real = tools.find((t) => t.name === 'list-knowledge')!
const listing: Tool = { ...real, call: (input, deps) => real.call(input, { ...deps, knowledge: { ...deps.knowledge!, bases: async () => [{ name: 'acme-contracts', title: 'Contracts of Acme', customer: 'acme' }, { name: 'help', title: 'Help' }, { name: 'private', title: 'Private', customer: 'zeta' }] } }) }

const settings = (s: Record<string, unknown> = {}) => ({ knowledge: ['help'], model: 'script', ...s })
const turn = (message: string, s: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => ({ assistant: 'help', conversation: 'c1', message, settings: settings(s), ...more })
/**
 * One turn as the assistant service starts it: the kind "chat" is what lets the box take the settings that come
 * with the message. A run started any other way with settings in its input stops (see the test at the end).
 */
const turnOnce = async (input: unknown, customer?: string) => {
  const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'assistant-help', input, triggerKind: 'chat', ...(customer ? { customer } : {}) })
  await p.engine.process(T, runId)
  return (await p.services.runs.get(T, runId))!
}
const node = (v: Awaited<ReturnType<typeof runOnce>>, id: string) => v.nodes.find((n: any) => n.nodeId === id)! as any
const reply = (v: Awaited<ReturnType<typeof runOnce>>) => node(v, 'answer').output as AssistantReply
const called = (v: Awaited<ReturnType<typeof runOnce>>, type: string) => v.events.filter((e) => e.type === type && e.nodeId === 'answer').map((e) => e.data.name)
const answer = (text: string, more: Record<string, unknown> = {}) => ({ action: 'answer', answer: text, found: true, ...more })

beforeAll(async () => {
  p = await createPlatform({ components: [question], extraProviders: [script], tools: [listing], worker: { retryInMs: 0 } })
  await p.services.admin.ensureTenant(T)
  // before the workflows: a deployment keeps the prompt versions it was made with
  for (const [key, text] of Object.entries(assistantPrompts)) await p.services.prompts.addVersion(T, key, text, { by: 'test', note: 'first version', label: 'live' })
  await p.knowledge.create(T, { title: 'Help' }, 'me')
  await p.knowledge.add(T, 'help', { title: 'Card', data: 'The refund of a card fee takes 5 days.' }, 'me')
  await p.knowledge.add(T, 'help', { title: 'Loan', data: 'The refund of a loan fee takes 9 days.' }, 'me')
  await p.knowledge.create(T, { title: 'Private' }, 'me')
  await p.knowledge.add(T, 'private', { title: 'Pay', data: 'The refund of a salary advance is never due.' }, 'me')
  await p.knowledge.create(T, { title: 'Acme contracts' }, 'me')
  await p.knowledge.add(T, 'acme-contracts', { title: 'Contract', data: 'For Acme the refund of any fee takes 2 days.' }, 'me')
  const declared = parseClientTables(ORDERS)
  const plan = await p.services.clientTables.plan(T, 'clients/a/shop', declared)
  await p.services.clientTables.apply(T, 'clients/a/shop', declared, { hash: plan.hash, by: 'owner@test' })
  await p.services.clientTables.rows(T, 'live').insert('orders', { order_no: 'A-1', status: 'sent' })
  await p.deployWorkflow(T, CHAT)
  await p.deployWorkflow(T, PLAIN)
}, 120000)
afterAll(() => p.close())

describe('a turn of a conversation is a run', () => {
  it('searches the documents, looks a row up, answers with its sources, and a replay gives the same reply without a model', async () => {
    play = (_r, n) => (n === 1 ? { action: 'tool', tool: 'table-find', input: { table: 'orders', where: { order_no: 'A-1' } } } : answer('Order A-1 was sent. The refund of a card fee takes 5 days [1].', { cites: [1] }))
    asked = 0
    const v = await turnOnce(turn('Where is order A-1, and how long does the refund of a card fee take?', { tables: ['orders'] }))
    expect(v.run.status).toBe('finished')
    const first = reply(v)
    expect(first).toMatchObject({ answer: 'Order A-1 was sent. The refund of a card fee takes 5 days [1].', found: true, cites: [1], handover: null, question: 'Where is order A-1, and how long does the refund of a card fee take?' })
    expect(first.sources[0]).toMatchObject({ n: 1, id: 'card', base: 'help', title: 'Card', text: 'The refund of a card fee takes 5 days.' })
    expect(first.steps.map((s) => [s.kind, s.name, s.found])).toEqual([['search', 'help', first.sources.length], ['tool', 'table-find', 1], ['model', 'answer', undefined]])
    // every outside call of the turn is in the record of the run
    expect(called(v, 'call.tool')).toEqual(['search-knowledge', 'table-find'])
    expect(called(v, 'call.model')).toEqual(['script', 'script'])
    expect(asked).toBe(2)
    // the model read the row of the table in its second step
    const second = v.events.filter((e) => e.type === 'call.model')[1]!.data.input.prompt as string
    expect(second).toContain('tool table-find answered: {"rows":[{"order_no":"A-1","status":"sent"}]}')

    // the documents, the table and the model say something else now: the replay works with what the run had
    play = () => answer('Something else entirely.')
    await p.knowledge.change(T, 'help', 'card', { enabled: false }, 'me')
    await p.services.clientTables.rows(T, 'live').update('orders', { order_no: 'A-1' }, { status: 'lost' })
    const again = await p.engine.replay({ tenantId: T, sourceRunId: v.run.id })
    await p.knowledge.change(T, 'help', 'card', { enabled: true }, 'me')
    await p.services.clientTables.rows(T, 'live').update('orders', { order_no: 'A-1' }, { status: 'sent' })
    expect(again.status).toBe('finished')
    const r = (await p.services.runs.get(T, again.runId))!
    expect(reply(r)).toEqual(first)
    expect(asked).toBe(2)
    expect(r.events.filter((e) => e.type.startsWith('call.') && !e.data.replayed)).toEqual([])
  })

  it('rewrites a follow-up with the earlier turns it was given, and replays that too', async () => {
    play = (r) => (r.meta?.promptKey === 'assistant.rewrite' ? { question: 'How long does the refund of a loan fee take?' } : answer('It takes 9 days [1].'))
    asked = 0
    const v = await turnOnce(turn('And for a loan?', {}, { history: [{ role: 'customer', text: 'How long does the refund of a card fee take?' }, { role: 'assistant', text: 'It takes 5 days [1].' }] }))
    expect(reply(v)).toMatchObject({ question: 'How long does the refund of a loan fee take?', answer: 'It takes 9 days [1].', cites: [1] })
    expect(reply(v).sources[0]).toMatchObject({ id: 'loan' })
    expect(asked).toBe(2)
    const again = await p.engine.replay({ tenantId: T, sourceRunId: v.run.id })
    expect(reply((await p.services.runs.get(T, again.runId))!)).toEqual(reply(v))
    expect(asked).toBe(2)
  })

  it('never calls what the settings do not allow, whatever the model asks for', async () => {
    play = (_r, n) => (n === 1 ? { action: 'tool', tool: 'search-knowledge', input: { base: 'private', question: 'salary advance' } }
      : n === 2 ? { action: 'tool', tool: 'table-insert', input: { table: 'orders', row: { order_no: 'B-2', status: 'made up' } } }
      : n === 3 ? { action: 'tool', tool: 'table-find', input: { table: 'orders' } }
      : answer('A card fee is refunded in 5 days [1].'))
    asked = 0
    const v = await turnOnce(turn('How long does the refund of a card fee take?'))
    expect(v.run.status).toBe('finished')
    // the first search is the only tool call in the record
    expect(called(v, 'call.tool')).toEqual(['search-knowledge'])
    expect(v.events.filter((e) => e.type === 'call.tool').map((e) => e.data.input.base)).toEqual(['help'])
    expect(reply(v).steps.filter((s) => s.kind === 'tool').map((s) => s.detail)).toEqual([
      'refused: the collection "private" is not one you may search; allowed: help',
      'refused: tool "table-insert" is not allowed here; allowed: search-knowledge',
      'refused: tool "table-find" is not allowed here; allowed: search-knowledge',
    ])
    expect(reply(v).sources.every((s) => s.base === 'help')).toBe(true)
    expect((await p.services.clientTables.rows(T, 'live').find('orders')).rows).toHaveLength(1)
    // the model was told, in its next step
    const prompts = v.events.filter((e) => e.type === 'call.model').map((e) => e.data.input.prompt as string)
    expect(prompts[1]).toContain('the collection "private" is not one you may search; allowed: help')
    expect(prompts[3]).toContain('tool "table-find" is not allowed here')
  })

  it('goes on without a collection that cannot be searched; the replay of such a turn stops and says why', async () => {
    play = () => answer('It takes 5 days [1].')
    asked = 0
    const v = await turnOnce(turn('How long does the refund of a card fee take?', { knowledge: ['gone', 'help'] }))
    expect(v.run.status).toBe('finished')
    expect(reply(v)).toMatchObject({ answer: 'It takes 5 days [1].', found: true, cites: [1] })
    expect(reply(v).steps[0]).toMatchObject({ kind: 'search', name: 'gone', found: 0, detail: expect.stringMatching(/^failed: /) })
    // a call that failed is not in the record, so the replay cannot give the same reply: it fails, and asks no model
    const again = await p.engine.replay({ tenantId: T, sourceRunId: v.run.id })
    expect(again.status).toBe('failed')
    expect((await p.services.runs.get(T, again.runId))!.run.error).toMatch(/not in the recording/)
    expect(asked).toBe(1)
  })

  it('passes a message with braces in it on as it was typed, and replays it', async () => {
    const message = 'What does {{customer.name}} or {{sources}} mean in the refund of a card fee?'
    play = () => answer('It takes 5 days [1].')
    asked = 0
    const v = await turnOnce(turn(message, { instructions: 'Greet with {{customer.greeting}}.' }))
    expect(v.run.status).toBe('finished')
    expect(reply(v)).toMatchObject({ question: message, answer: 'It takes 5 days [1].', found: true })
    const prompt = v.events.find((e) => e.type === 'call.model')!.data.input.prompt as string
    expect(prompt).toContain(`The message of the customer:\n${message}\n`)
    expect(prompt).toContain('Greet with {{customer.greeting}}.')
    expect(prompt).toContain('Sources:\n[1] Card\n')
    const again = await p.engine.replay({ tenantId: T, sourceRunId: v.run.id })
    expect(again.status).toBe('finished')
    expect(reply((await p.services.runs.get(T, again.runId))!)).toEqual(reply(v))
    expect(asked).toBe(1)
  })

  it('says what the settings say when the documents do not cover the question', async () => {
    play = () => answer('The moon is about 384,000 km away.')
    const v = await turnOnce(turn('xylophone zeppelin', { nothingFound: 'That is not in our help pages.' }))
    expect(reply(v)).toMatchObject({ answer: 'That is not in our help pages.', found: false, sources: [], cites: [] })
  })

  it('searches the collections of the customer of the run as well, and not those of another customer', async () => {
    play = (_r, n) => (n === 1 ? { action: 'tool', tool: 'search-knowledge', input: { base: 'private', question: 'refund' } } : answer('For you it takes 2 days [1].'))
    asked = 0
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'assistant-help', input: turn('How long does the refund of a fee take?', { customerKnowledge: true }), triggerKind: 'chat', customer: 'acme' })
    await p.engine.process(T, runId)
    const v = (await p.services.runs.get(T, runId))!
    expect(v.run.status).toBe('finished')
    expect(called(v, 'call.tool')).toEqual(['list-knowledge', 'search-knowledge', 'search-knowledge'])
    expect(v.events.filter((e) => e.type === 'call.tool').map((e) => e.data.input.base)).toEqual([undefined, 'help', 'acme-contracts'])
    expect([...new Set(reply(v).sources.map((s) => s.base))].sort()).toEqual(['acme-contracts', 'help'])
    expect(reply(v).steps.find((s) => s.detail.startsWith('refused'))?.detail).toBe('refused: the collection "private" is not one you may search; allowed: help, acme-contracts')
  })
})

describe('a workflow with no chat', () => {
  it('uses the box with the settings written in the workflow', async () => {
    play = () => answer('It takes 5 days [1].', { cites: [1] })
    const v = await runOnce(p, 'faq', { question: 'How long does the refund of a card fee take?' })
    expect(v.run.status).toBe('finished')
    expect(reply(v)).toMatchObject({ answer: 'It takes 5 days [1].', found: true, cites: [1], handover: null })
    expect(reply(v).sources[0]).toMatchObject({ base: 'help', id: 'card' })
    expect(node(v, 'person').output).toMatchObject({ passed: false })
  })
  it('gives a rule something to send the run to a person with', async () => {
    play = () => answer('It takes 5 days [1].')
    const v = await runOnce(p, 'faq', { question: 'I have a complaint about the refund of a card fee' })
    expect(reply(v)).toMatchObject({ answer: 'A colleague will answer.', handover: { rule: 'topic', reason: 'the question is about "complaints"' } })
    expect(node(v, 'person').output).toMatchObject({ passed: true })
  })
})

describe('a run of the same workflow that the assistant service did not start', () => {
  it('stops when its input carries settings, and reads nothing', async () => {
    play = () => answer('The refund of a salary advance is never due [1].', { cites: [1] })
    asked = 0
    const v = await runOnce(p, 'assistant-help', turn('When is the refund of a salary advance due?', { knowledge: ['private'] }))
    expect(v.run.status).toBe('failed')
    expect(v.run.error).toMatch(/not taken from the input of a run/)
    expect(called(v, 'call.tool')).toEqual([])
    expect(asked).toBe(0)
  })
  it('a replay of it stops the same way, and a replay of a real turn does not', async () => {
    play = () => answer('It takes 5 days [1].', { cites: [1] })
    const forged = await runOnce(p, 'assistant-help', turn('How long does the refund of a card fee take?'))
    const again = await p.engine.replay({ tenantId: T, sourceRunId: forged.run.id })
    expect((await p.services.runs.get(T, again.runId))!.run.error).toMatch(/not taken from the input of a run/)
    const real = await turnOnce(turn('How long does the refund of a card fee take?'))
    expect(real.run.status).toBe('finished')
    const once = await p.engine.replay({ tenantId: T, sourceRunId: real.run.id })
    expect(once.status).toBe('finished')
    // a replay of the replay is still a turn of a conversation
    const twice = await p.engine.replay({ tenantId: T, sourceRunId: once.runId })
    expect(twice.status).toBe('finished')
    expect(reply((await p.services.runs.get(T, twice.runId))!)).toEqual(reply(real))
  })
})
