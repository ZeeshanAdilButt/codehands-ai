import { describe, expect, it } from 'vitest'
import { FatalError, renderTemplate } from '@ap/core'
import { DEFAULT_ASSISTANT_SETTINGS, type AssistantReply, type KnowledgeReader, type ModelRequest } from '@ap/ports'
import { AssistantSettingsSchema, AssistantTurnInputSchema, asksForPerson, assistantPrompts, library, tools, topicIn } from '@ap/components'
import assistant from '../packages/components/src/agents/assistant.ts'
import chat from '../packages/components/src/triggers/chat.ts'

/**
 * The assistant box alone, with a stand-in for what the harness gives it: the real prompt texts, a model that plays a
 * script, and tools that answer what the test says. The same box inside a deployed workflow, and its replay, are in
 * assistant-run.test.ts.
 */
type Script = (req: ModelRequest, key: string, n: number) => unknown

function rig(script: Script, o: { tools?: Record<string, (input: any) => unknown>; customer?: string; chatTurn?: boolean } = {}) {
  const calls: { key: string; prompt: string; model: string }[] = []
  const toolCalls: { name: string; input: any }[] = []
  const ctx: any = {
    tenantId: 't', runId: 'r1', nodeId: 'answer', attempt: 1, feedback: [], dryRun: false, customer: o.customer, chatTurn: o.chatTurn ?? true,
    prompt: async (key: string, vars: Record<string, unknown>) => ({ key, text: renderTemplate(assistantPrompts[key]!, vars), template: assistantPrompts[key]!, versions: [], memoryIds: [] }),
    model: {
      generate: async (req: ModelRequest) => {
        const key = req.meta!.promptKey!
        calls.push({ key, prompt: req.prompt, model: req.model })
        const json = script(req, key, calls.filter((c) => c.key === key).length)
        return { text: typeof json === 'string' ? json : JSON.stringify(json), json: typeof json === 'string' ? undefined : json, model: req.model, provider: 'fake', tokensIn: 1, tokensOut: 1, costUsd: 0 }
      },
    },
    tools: {
      call: async (name: string, input: any) => {
        toolCalls.push({ name, input })
        if (!o.tools?.[name]) throw new Error(`no tool ${name}`)
        return o.tools[name]!(input)
      },
    },
  }
  const turn = (input: Record<string, unknown>, config: Record<string, unknown> = {}) =>
    assistant.run({ input: assistant.input.parse(input), config: assistant.config.parse(config), ctx }) as Promise<AssistantReply>
  return { turn, calls, toolCalls, of: (key: string) => calls.filter((c) => c.key === key) }
}

const passage = (id: string, title: string, text: string, match = 0.8) => ({ id, document: id.split('#')[0]!, title, page: 1, text, match, by: { keyword: { rank: 1, score: 2 } } })
const NONE = { found: false, passages: [], searched: ['keyword'], warnings: [] }
const HELP = { found: true, passages: [passage('card', 'Card fees', 'The refund of a card fee takes 5 days.'), passage('loan', 'Loan fees', 'The refund of a loan fee takes 9 days.', 0.6)], searched: ['keyword'], warnings: [] }
/** A search tool that answers per collection. */
const search = (by: Record<string, unknown>) => (input: { base: string }) => by[input.base] ?? NONE
const answer = (text: string, more: Record<string, unknown> = {}) => ({ action: 'answer', answer: text, found: true, ...more })
const steps = (r: AssistantReply, kind: string) => r.steps.filter((s) => s.kind === kind)

describe('the shapes of an assistant', () => {
  it('fills every setting that is left out, so settings written by hand or saved earlier still load', () => {
    expect(AssistantSettingsSchema.parse({})).toEqual(DEFAULT_ASSISTANT_SETTINGS)
    const s = AssistantSettingsSchema.parse({ knowledge: ['help'], handover: { afterMisses: 2 }, show: { customer: 'quotes' }, later: 'a field of a newer version' })
    expect(s).toEqual({ ...DEFAULT_ASSISTANT_SETTINGS, knowledge: ['help'], handover: { ...DEFAULT_ASSISTANT_SETTINGS.handover, afterMisses: 2 }, show: { customer: 'quotes', admin: 'full' } })
    expect(() => AssistantSettingsSchema.parse({ maxSteps: 0 })).toThrow()
    expect(() => AssistantSettingsSchema.parse({ followUps: 'sometimes' })).toThrow()
  })
  it('the chat trigger hands on the turn as it was asked', async () => {
    const turn = { assistant: 'help', settings: { ...DEFAULT_ASSISTANT_SETTINGS, knowledge: ['help'] }, conversation: 'c1', message: 'How long does a refund take?', history: [{ role: 'customer', text: 'Hello' }], misses: 1 }
    expect(await chat.run({ input: chat.input.parse(turn), config: {}, ctx: {} as any })).toEqual(turn)
    expect(AssistantTurnInputSchema.parse({ message: 'Hello' })).toEqual({ assistant: '', settings: DEFAULT_ASSISTANT_SETTINGS, conversation: '', message: 'Hello', history: [], misses: 0 })
    expect(() => AssistantTurnInputSchema.parse({ message: '' })).toThrow()
  })
  it('both are in the library, and the box asks for its prompts by name', () => {
    expect(library.map((c) => c.name)).toEqual(expect.arrayContaining(['triggers/chat', 'agents/assistant']))
    expect(assistant.prompts).toEqual(Object.keys(assistantPrompts).sort())
    expect(assistant.kind).toBe('agent')
  })
})

describe('an answer from the documents', () => {
  it('searches the allowed collection, shows the model numbered sources and gives the answer with its cites', async () => {
    const r = rig(() => answer('A card fee is refunded in 5 days [1], a loan fee in 9 days [2].', { cites: [1, 2] }), { tools: { 'search-knowledge': search({ help: HELP }) } })
    const reply = await r.turn({ message: 'How long does a refund take?', settings: { knowledge: ['help'], model: 'some-model' } })
    expect(reply).toMatchObject({ answer: 'A card fee is refunded in 5 days [1], a loan fee in 9 days [2].', found: true, question: 'How long does a refund take?', cites: [1, 2], handover: null })
    expect(reply.sources).toEqual([
      { n: 1, id: 'card', base: 'help', document: 'card', title: 'Card fees', page: 1, text: 'The refund of a card fee takes 5 days.', match: 0.8, by: ['keyword'] },
      { n: 2, id: 'loan', base: 'help', document: 'loan', title: 'Loan fees', page: 1, text: 'The refund of a loan fee takes 9 days.', match: 0.6, by: ['keyword'] },
    ])
    expect(reply.steps).toEqual([
      { kind: 'search', name: 'help', detail: 'keyword: card, loan', found: 2 },
      { kind: 'model', name: 'answer', detail: 'A card fee is refunded in 5 days [1], a loan fee in 9 days [2].' },
    ])
    expect(r.toolCalls).toEqual([{ name: 'search-knowledge', input: { base: 'help', question: 'How long does a refund take?' } }])
    // one model call, to the model of the settings, with the grounded prompt and the sources by number
    expect(r.calls.map((c) => [c.key, c.model])).toEqual([['assistant.answer', 'some-model']])
    expect(r.calls[0]!.prompt).toMatch(/^You answer the question of a customer\. Answer only from the numbered sources/)
    expect(r.calls[0]!.prompt).toContain('[1] Card fees\nThe refund of a card fee takes 5 days.\n\n[2] Loan fees\n')
    expect(r.calls[0]!.prompt).toContain('Cite the sources your answer rests on as [1], [2]')
    expect(assistant.output.parse(reply)).toEqual(reply)
  })

  it('drops a cite that is not among the sources, from the list and from the text', async () => {
    const r = rig(() => answer('It takes 5 days [1]. A wire takes 2 days [7].', { cites: [1, 7, 'x'] }), { tools: { 'search-knowledge': search({ help: HELP }) } })
    const reply = await r.turn({ message: 'How long does a refund take?', settings: { knowledge: ['help'] } })
    expect(reply.cites).toEqual([1])
    expect(reply.answer).toBe('It takes 5 days [1]. A wire takes 2 days.')
    expect(steps(reply, 'check')).toEqual([{ kind: 'check', name: 'cites', detail: 'dropped [7]: not among the sources' }])
  })

  it('counts a source that is marked in the text but left out of the list', async () => {
    const r = rig(() => answer('It takes 9 days [2].'), { tools: { 'search-knowledge': search({ help: HELP }) } })
    expect((await r.turn({ message: 'A loan fee?', settings: { knowledge: ['help'] } })).cites).toEqual([2])
  })

  it('takes the best of every collection first, and searches each once', async () => {
    const other = { found: true, passages: [passage('terms#1', 'Terms', 'Fees are set once a year.'), passage('terms#2', 'Terms', 'Fees are listed on the price sheet.')], searched: ['keyword', 'meaning'], warnings: ['one document has no vectors'] }
    const r = rig(() => answer('See the terms [2].'), { tools: { 'search-knowledge': search({ help: HELP, policies: other }) } })
    const reply = await r.turn({ message: 'fees', settings: { knowledge: ['help', 'policies', 'help'] } })
    expect(reply.sources.map((s) => [s.n, s.base, s.id])).toEqual([[1, 'help', 'card'], [2, 'policies', 'terms#1'], [3, 'help', 'loan'], [4, 'policies', 'terms#2']])
    expect(r.toolCalls.map((c) => c.input.base)).toEqual(['help', 'policies'])
    expect(steps(reply, 'search')[1]).toEqual({ kind: 'search', name: 'policies', detail: 'keyword, meaning: terms#1, terms#2. one document has no vectors', found: 2 })
  })
})

describe('nothing found', () => {
  it('says the words of the settings when the search finds nothing, whatever the model wrote', async () => {
    const r = rig(() => answer('I believe it takes about a week.'), { tools: { 'search-knowledge': search({}) } })
    const reply = await r.turn({ message: 'How long does a refund take?', settings: { knowledge: ['help'], nothingFound: 'I do not know that.' } })
    expect(reply).toMatchObject({ answer: 'I do not know that.', found: false, sources: [], cites: [], handover: null })
    expect(reply.steps).toEqual([
      { kind: 'search', name: 'help', detail: 'nothing fits', found: 0 },
      { kind: 'model', name: 'answer', detail: 'I believe it takes about a week.' },
      { kind: 'check', name: 'grounded', detail: 'it answered, but nothing it may read was found' },
    ])
    expect(r.calls[0]!.prompt).toContain('Sources:\n(none)')
  })

  it('says them too when the model itself says that the sources do not cover the question', async () => {
    const r = rig(() => ({ action: 'answer', answer: 'The sources are about fees, not about opening hours.', found: false, cites: [1] }), { tools: { 'search-knowledge': search({ help: HELP }) } })
    const reply = await r.turn({ message: 'When are you open?', settings: { knowledge: ['help'] } })
    expect(reply).toMatchObject({ answer: DEFAULT_ASSISTANT_SETTINGS.nothingFound, found: false, cites: [] })
    expect(reply.sources).toHaveLength(2)
    expect(steps(reply, 'check')).toEqual([{ kind: 'check', name: 'found', detail: 'the model said that nothing covers the question' }])
  })

  it('lets an assistant that may add what it knows answer with no source, with the other prompt', async () => {
    const r = rig(() => answer('Most banks take about a week.'), { tools: { 'search-knowledge': search({}) } })
    const reply = await r.turn({ message: 'How long does a refund take?', settings: { knowledge: ['help'], grounded: false } })
    expect(reply).toMatchObject({ answer: 'Most banks take about a week.', found: true, cites: [] })
    expect(r.calls.map((c) => c.key)).toEqual(['assistant.open'])
    expect(r.calls[0]!.prompt).toContain('you may answer from what you know yourself')
  })

  it('an assistant with nothing to read asks the model once and finds nothing', async () => {
    const r = rig(() => answer('Hello!'))
    const reply = await r.turn({ message: 'Hello' })
    expect(reply).toMatchObject({ answer: DEFAULT_ASSISTANT_SETTINGS.nothingFound, found: false })
    expect(r.toolCalls).toEqual([])
    expect(r.calls[0]!.prompt).toContain('Tools you may call:\n(none)')
  })
})

describe('a step with a tool', () => {
  const ORDER = { rows: [{ order_no: 'A-1', status: 'sent', total: 12.5 }] }

  it('looks a row up in an allowed table, shows it to the model, and the answer may rest on it', async () => {
    const r = rig((_req, _key, n) => (n === 1 ? { action: 'tool', tool: 'table-find', input: { table: 'orders', where: { order_no: 'A-1' }, columns: 'all of them' } } : answer('Order A-1 was sent.')), { tools: { 'table-find': () => ORDER } })
    const reply = await r.turn({ message: 'Where is order A-1?', settings: { tables: ['orders'] } })
    expect(reply).toMatchObject({ answer: 'Order A-1 was sent.', found: true, sources: [], cites: [] })
    // only the fields the tool knows are passed on
    expect(r.toolCalls).toEqual([{ name: 'table-find', input: { table: 'orders', where: { order_no: 'A-1' }, limit: 10 } }])
    expect(steps(reply, 'tool')).toEqual([{ kind: 'tool', name: 'table-find', detail: '{"limit":10,"table":"orders","where":{"order_no":"A-1"}} answered {"rows":[{"order_no":"A-1","status":"sent","total":12.5}]}', found: 1 }])
    expect(r.calls[0]!.prompt).toContain('table-find, input {"table":"<table>","where":{"<column>":"<equal value>"},"limit":10}, on the tables: orders')
    expect(r.calls[0]!.prompt).toContain('What came back so far:\n(nothing yet)')
    expect(r.calls[1]!.prompt).toContain('What came back so far:\ntool table-find answered: {"rows":[{"order_no":"A-1","status":"sent","total":12.5}]}')
  })

  it('finds nothing when the table has no such row', async () => {
    const r = rig((_req, _key, n) => (n === 1 ? { action: 'tool', tool: 'table-find', input: { table: 'orders', where: { order_no: 'Z-9' } } } : answer('Order Z-9 was sent.')), { tools: { 'table-find': () => ({ rows: [] }) } })
    expect(await r.turn({ message: 'Where is order Z-9?', settings: { tables: ['orders'] } })).toMatchObject({ found: false, answer: DEFAULT_ASSISTANT_SETTINGS.nothingFound })
  })

  it('searches again with other words, and numbers what is new after what it had', async () => {
    const more = { found: true, passages: [passage('card', 'Card fees', 'The refund of a card fee takes 5 days.'), passage('wire', 'Wires', 'A wire takes 2 days.')], searched: ['keyword'], warnings: [] }
    let searches = 0
    const r = rig((_req, _key, n) => (n === 1 ? { action: 'tool', tool: 'search-knowledge', input: { base: 'help', question: 'wire transfer time', take: 3, anything: 'else' } } : answer('A wire takes 2 days [3].', { cites: [3] })), {
      tools: { 'search-knowledge': () => (++searches === 1 ? HELP : more) },
    })
    const reply = await r.turn({ message: 'How long does a wire take?', settings: { knowledge: ['help'] } })
    expect(r.toolCalls[1]).toEqual({ name: 'search-knowledge', input: { base: 'help', question: 'wire transfer time', take: 3 } })
    expect(reply.sources.map((s) => [s.n, s.id])).toEqual([[1, 'card'], [2, 'loan'], [3, 'wire']])
    expect(reply).toMatchObject({ cites: [3], found: true })
    expect(r.calls[1]!.prompt).toContain('search-knowledge found in "help":\nsources you already have: [1]\n[3] Wires\nA wire takes 2 days.')
    expect(r.calls[1]!.prompt).toContain('[2] Loan fees\nThe refund of a loan fee takes 9 days.\n\n[3] Wires\nA wire takes 2 days.')
  })

  it('calls a tool that the settings name, with the input of the model', async () => {
    const r = rig((_req, _key, n) => (n === 1 ? { action: 'tool', tool: 'mcp.shop.order-status', input: { order: 'A-1' } } : answer('It is on its way.')), { tools: { 'mcp.shop.order-status': (i) => ({ order: i.order, status: 'on its way' }) } })
    const reply = await r.turn({ message: 'Where is order A-1?', settings: { tools: ['mcp.shop.order-status'] } })
    expect(reply).toMatchObject({ answer: 'It is on its way.', found: true })
    expect(r.toolCalls).toEqual([{ name: 'mcp.shop.order-status', input: { order: 'A-1' } }])
  })

  it('tells the model when a tool failed, and goes on', async () => {
    const r = rig((_req, _key, n) => (n === 1 ? { action: 'tool', tool: 'table-find', input: { table: 'orders' } } : answer('I cannot look that up right now.', { found: false })), { tools: { 'table-find': () => { throw new Error('the table is being changed') } } })
    const reply = await r.turn({ message: 'Where is order A-1?', settings: { tables: ['orders'] } })
    expect(reply.found).toBe(false)
    expect(steps(reply, 'tool')).toEqual([{ kind: 'tool', name: 'table-find', detail: 'failed: the table is being changed' }])
    expect(r.calls[1]!.prompt).toContain('tool table-find failed: the table is being changed')
  })

  it('does not go on after an error that ends the run, such as a spending limit', async () => {
    const r = rig(() => ({ action: 'tool', tool: 'table-find', input: { table: 'orders' } }), { tools: { 'table-find': () => { throw new FatalError('cost is over the run limit', 'budget_exceeded') } } })
    await expect(r.turn({ message: 'Where is order A-1?', settings: { tables: ['orders'] } })).rejects.toThrow(/over the run limit/)
    const s = rig(() => answer('x'), { tools: { 'search-knowledge': () => { throw new FatalError('replay: not in the recording', 'replay_miss') } } })
    await expect(s.turn({ message: 'Hello', settings: { knowledge: ['help'] } })).rejects.toThrow(/not in the recording/)
  })

  it('goes on without a collection whose search fails, and says so in its steps', async () => {
    const r = rig(() => answer('It takes 5 days [1].'), { tools: { 'search-knowledge': (i) => { if (i.base === 'closed') throw new Error('this workflow may not search "closed"'); return HELP } } })
    const reply = await r.turn({ message: 'refund', settings: { knowledge: ['closed', 'help'] } })
    expect(reply).toMatchObject({ found: true, cites: [1] })
    expect(steps(reply, 'search')[0]).toEqual({ kind: 'search', name: 'closed', detail: 'failed: this workflow may not search "closed"', found: 0 })
  })
})

describe('what the model may not reach', () => {
  const settings = { knowledge: ['help'], tables: ['orders'], tools: ['table-insert'] }
  /** The model asks for one thing it may not have, then answers. */
  const asking = (tool: string, input: unknown) => rig((_req, _key, n) => (n === 1 ? { action: 'tool', tool, input } : answer('It takes 5 days [1].')), { tools: { 'search-knowledge': search({ help: HELP, private: HELP }), 'table-find': () => ({ rows: [{ secret: 1 }] }), 'table-insert': () => ({ inserted: true }), 'send-email': () => ({ sent: true }) } })
  const refused = async (tool: string, input: unknown, why: string, s: Record<string, unknown> = settings) => {
    const r = asking(tool, input)
    const reply = await r.turn({ message: 'How long does a refund take?', settings: s })
    // the only call is the first search: the tool the model named was never called
    expect(r.toolCalls.map((c) => [c.name, c.input.base])).toEqual(s.knowledge ? [['search-knowledge', 'help']] : [])
    expect(steps(reply, 'tool')).toEqual([{ kind: 'tool', name: tool, detail: `refused: ${why}` }])
    expect(r.calls[1]!.prompt).toContain(`What came back so far:\n${why}`)
    return reply
  }

  it('refuses a tool that the settings do not name, and tells the model', async () => {
    const reply = await refused('send-email', { to: 'all@example.com' }, 'tool "send-email" is not allowed here; allowed: search-knowledge, table-find, table-insert')
    expect(reply).toMatchObject({ answer: 'It takes 5 days [1].', found: true, cites: [1] })
  })
  it('refuses a collection that is not on its list', async () => {
    await refused('search-knowledge', { base: 'private', question: 'salaries' }, 'the collection "private" is not one you may search; allowed: help')
  })
  it('refuses a table that is not on its list', async () => {
    await refused('table-find', { table: 'salaries' }, 'the table "salaries" is not one you may use; allowed: orders')
    await refused('table-find', { where: { a: 1 } }, 'table-find needs a "table" in its input; allowed: orders')
  })
  it('holds a tool that the settings name to the list of tables too', async () => {
    await refused('table-insert', { table: 'salaries', row: { a: 1 } }, 'the table "salaries" is not one you may use; allowed: orders')
  })
  it('never writes to a table unless the settings name the tool that writes', async () => {
    await refused('table-insert', { table: 'orders', row: { order_no: 'X' } }, 'tool "table-insert" is not allowed here; allowed: search-knowledge, table-find', { knowledge: ['help'], tables: ['orders'] })
    const r = asking('table-insert', { table: 'orders', row: { order_no: 'X' } })
    await r.turn({ message: 'Add order X', settings })
    expect(r.toolCalls[1]).toEqual({ name: 'table-insert', input: { table: 'orders', row: { order_no: 'X' } } })
  })
  it('has no search and no table tool when the settings give it nothing to read', async () => {
    await refused('search-knowledge', { base: 'help', question: 'x' }, 'tool "search-knowledge" is not allowed here; allowed: none', {})
    await refused('table-find', { table: 'orders' }, 'tool "table-find" is not allowed here; allowed: none', {})
  })
  it('refuses a search with no question', async () => {
    await refused('search-knowledge', { base: 'help' }, 'search-knowledge needs the input {"base":"<collection>","question":"<what to look for>"}')
  })
})

describe('the steps of one turn', () => {
  it('stops at the number of steps of the settings, and says that it found nothing', async () => {
    const r = rig(() => ({ action: 'tool', tool: 'table-find', input: { table: 'orders' } }), { tools: { 'table-find': () => ({ rows: [{ a: 1 }] }) } })
    const reply = await r.turn({ message: 'Where is my order?', settings: { tables: ['orders'], maxSteps: 3 } })
    expect(r.calls).toHaveLength(3)
    expect(reply).toMatchObject({ answer: DEFAULT_ASSISTANT_SETTINGS.nothingFound, found: false })
    expect(reply.steps.at(-1)).toEqual({ kind: 'check', name: 'steps', detail: 'no answer in 3 steps' })
    expect(r.calls[0]!.prompt).toContain('You have 3 steps left.')
    expect(r.calls[2]!.prompt).toContain('This is your last step: give the answer now.')
  })
  it('never takes more steps than the workflow allows', async () => {
    const r = rig(() => ({ action: 'tool', tool: 'table-find', input: { table: 'orders' } }), { tools: { 'table-find': () => ({ rows: [] }) } })
    await r.turn({ message: 'Where is my order?', settings: { tables: ['orders'], maxSteps: 6 } }, { maxSteps: 2 })
    expect(r.calls).toHaveLength(2)
  })
  it('counts an answer that is not one of the two actions as a step, and tells the model what was wrong', async () => {
    const r = rig((_req, _key, n) => (n === 1 ? 'It takes 5 days.' : n === 2 ? { action: 'dance' } : answer('It takes 5 days [1].')), { tools: { 'search-knowledge': search({ help: HELP }) } })
    const reply = await r.turn({ message: 'refund', settings: { knowledge: ['help'] } })
    expect(reply).toMatchObject({ answer: 'It takes 5 days [1].', found: true, cites: [1] })
    expect(r.calls).toHaveLength(3)
    expect(r.calls[2]!.prompt.match(/your answer was not one of the allowed actions/g)).toHaveLength(2)
    expect(steps(reply, 'model').map((s) => s.detail.split(':')[0])).toEqual(['your answer was not one of the allowed actions', 'your answer was not one of the allowed actions', 'It takes 5 days [1].'])
  })
  it('uses the model of the workflow when the settings name none', async () => {
    const r = rig(() => answer('Hello'))
    await r.turn({ message: 'Hello' }, { model: 'workflow-model' })
    await r.turn({ message: 'Hello' })
    expect(r.calls.map((c) => c.model)).toEqual(['workflow-model', 'fake-fast'])
  })
  it('takes the settings that come with the message before the ones written in the workflow', async () => {
    const r = rig(() => answer('x [1]'), { tools: { 'search-knowledge': search({ help: HELP, other: HELP }) } })
    await r.turn({ message: 'fees' }, { assistant: { knowledge: ['other'] } })
    await r.turn({ message: 'fees', settings: { knowledge: ['help'] } }, { assistant: { knowledge: ['other'] } })
    expect(r.toolCalls.map((c) => c.input.base)).toEqual(['other', 'help'])
  })
})

describe('a follow-up', () => {
  const history = [{ role: 'customer', text: 'How long does the refund of a card fee take?' }, { role: 'assistant', text: 'It takes 5 days [1].' }]
  const script: Script = (_req, key) => (key === 'assistant.rewrite' ? { question: 'How long does the refund of a loan fee take?' } : answer('It takes 9 days [2].'))

  it('is made into a full question first, and that question is what is searched', async () => {
    const r = rig(script, { tools: { 'search-knowledge': search({ help: HELP }) } })
    const reply = await r.turn({ message: 'And for a loan?', history, settings: { knowledge: ['help'] } })
    expect(reply).toMatchObject({ question: 'How long does the refund of a loan fee take?', answer: 'It takes 9 days [2].', cites: [2] })
    expect(reply.steps[0]).toEqual({ kind: 'rewrite', name: 'follow-up', detail: 'How long does the refund of a loan fee take?' })
    expect(r.toolCalls[0]!.input).toEqual({ base: 'help', question: 'How long does the refund of a loan fee take?' })
    expect(r.calls.map((c) => c.key)).toEqual(['assistant.rewrite', 'assistant.answer'])
    expect(r.calls[0]!.prompt).toContain('customer: How long does the refund of a card fee take?\nassistant: It takes 5 days [1].\n\nThe new message:\nAnd for a loan?')
    // the model that answers sees the conversation, the message as typed and the full question
    expect(r.calls[1]!.prompt).toContain('The message of the customer:\nAnd for a loan?\n\nThe full question:\nHow long does the refund of a loan fee take?')
    expect(r.calls[1]!.prompt).toContain('assistant: It takes 5 days [1].')
  })
  it('is searched as typed when the settings say so, or when there is nothing before it', async () => {
    const r = rig(script, { tools: { 'search-knowledge': search({ help: HELP }) } })
    expect((await r.turn({ message: 'And for a loan?', history, settings: { knowledge: ['help'], followUps: 'as-is' } })).question).toBe('And for a loan?')
    expect((await r.turn({ message: 'And for a loan?', settings: { knowledge: ['help'] } })).question).toBe('And for a loan?')
    expect(r.of('assistant.rewrite')).toEqual([])
    expect(r.of('assistant.answer')[1]!.prompt).toContain('The conversation so far:\n(this is the first message)')
  })
  it('stays as typed when the model gives no question back', async () => {
    const r = rig((_req, key) => (key === 'assistant.rewrite' ? { question: '  ' } : answer('x [1]')), { tools: { 'search-knowledge': search({ help: HELP }) } })
    expect((await r.turn({ message: 'And for a loan?', history, settings: { knowledge: ['help'] } })).question).toBe('And for a loan?')
  })
  it('shows the model only as many earlier turns as the settings say', async () => {
    const long = [{ role: 'customer', text: 'first' }, { role: 'assistant', text: 'second' }, { role: 'person', text: 'third' }, { role: 'customer', text: 'fourth' }]
    const r = rig(script, { tools: { 'search-knowledge': search({ help: HELP }) } })
    await r.turn({ message: 'And for a loan?', history: long, settings: { knowledge: ['help'], history: 2 } })
    expect(r.calls[0]!.prompt).toContain('The conversation so far:\nperson: third\ncustomer: fourth\n')
    await r.turn({ message: 'And for a loan?', history: long, settings: { knowledge: ['help'], history: 0 } })
    expect(r.of('assistant.rewrite')).toHaveLength(1)
  })
})

describe('when a turn goes to a person', () => {
  const tools = { 'search-knowledge': search({ help: HELP }) }
  const MESSAGE = DEFAULT_ASSISTANT_SETTINGS.handover.message

  it('asked: the customer asks for a person in plain words, whatever the model says', async () => {
    const r = rig(() => answer('It takes 5 days [1].'), { tools })
    const reply = await r.turn({ message: 'This is no help. Can I talk to a real person?', settings: { knowledge: ['help'] } })
    expect(reply.handover).toEqual({ rule: 'asked', reason: 'the customer asked for a person' })
    // the customer is told the words of the settings; what the model wrote stays in its step
    expect(reply).toMatchObject({ answer: MESSAGE, cites: [], found: true })
    expect(reply.steps.slice(-2)).toEqual([{ kind: 'model', name: 'answer', detail: 'It takes 5 days [1].' }, { kind: 'check', name: 'handover', detail: 'the customer asked for a person' }])
  })
  it('asked: the model says that the customer asks for a person', async () => {
    const r = rig(() => answer('I will get somebody.', { askedForPerson: true }), { tools })
    expect((await r.turn({ message: 'Could one of your colleagues look at this?', settings: { knowledge: ['help'] } })).handover).toEqual({ rule: 'asked', reason: 'the customer asked for a person' })
  })
  it('asked: not when the settings switch the rule off', async () => {
    const r = rig(() => answer('It takes 5 days [1].', { askedForPerson: true }), { tools })
    const reply = await r.turn({ message: 'I want to speak to a human', settings: { knowledge: ['help'], handover: { whenAsked: false } } })
    expect(reply).toMatchObject({ handover: null, answer: 'It takes 5 days [1].' })
  })
  it('knows the plain ways to ask for a person, and does not take every message for one', () => {
    for (const yes of ['I want to talk to a human', 'can I speak with someone please', 'Let me chat with an agent', 'I need a real person', 'get me a manager', 'Please connect me', 'put me through to support', 'Is there a live agent?']) expect(asksForPerson(yes), yes).toBe(true)
    for (const no of ['How long does a refund take?', 'The person who signed is away', 'Which agent fee applies?', 'Can I talk about my order?', 'I want a refund']) expect(asksForPerson(no), no).toBe(false)
  })

  it('topic: a word of the list is in the message', async () => {
    const r = rig(() => answer('It takes 5 days [1].'), { tools })
    const reply = await r.turn({ message: 'I want to make a complaint about a fee', settings: { knowledge: ['help'], handover: { topics: ['legal advice', 'complaints'], message: 'A colleague will answer.' } } })
    expect(reply).toMatchObject({ handover: { rule: 'topic', reason: 'the question is about "complaints"' }, answer: 'A colleague will answer.' })
    expect(r.calls[0]!.prompt).toContain('Topics that go to a person: legal advice, complaints')
  })
  it('topic: the words are in the full question of a follow-up', async () => {
    const r = rig((_req, key) => (key === 'assistant.rewrite' ? { question: 'Can you give me legal advice on the loan contract?' } : answer('x')), { tools })
    const reply = await r.turn({ message: 'And on the contract?', history: [{ role: 'customer', text: 'Can you give advice?' }], settings: { knowledge: ['help'], handover: { topics: ['legal advice'] } } })
    expect(reply.handover).toEqual({ rule: 'topic', reason: 'the question is about "legal advice"' })
  })
  it('topic: the model names a topic of the list, and a topic that is not on the list does nothing', async () => {
    const s = { knowledge: ['help'], handover: { topics: ['Legal advice'] } }
    const r = rig(() => answer('x [1]', { topic: 'legal  ADVICE' }), { tools })
    expect((await r.turn({ message: 'Is this clause binding for me?', settings: s })).handover).toEqual({ rule: 'topic', reason: 'the question is about "Legal advice"' })
    const other = rig(() => answer('x [1]', { topic: 'the weather' }), { tools })
    expect((await other.turn({ message: 'Is this clause binding for me?', settings: s })).handover).toBeNull()
    const none = rig(() => answer('x [1]', { topic: 'legal advice' }), { tools })
    expect((await none.turn({ message: 'Is this clause binding for me?', settings: { knowledge: ['help'] } })).handover).toBeNull()
  })
  it('finds a topic by whole words only', () => {
    expect(topicIn(['refunds'], ['Can I get a refund?'])).toBe('refunds')
    expect(topicIn(['legal advice'], ['I need advice', 'is that legal'])).toBe('legal advice')
    expect(topicIn(['legal advice'], ['I need advice'])).toBeUndefined()
    expect(topicIn(['art'], ['when does it start'])).toBeUndefined()
    expect(topicIn([' '], ['anything'])).toBeUndefined()
  })

  it('misses: this answer and the ones before it found nothing', async () => {
    const s = { knowledge: ['help'], handover: { afterMisses: 2 } }
    const r = rig(() => answer('Sorry.', { found: false }), { tools })
    expect((await r.turn({ message: 'When are you open?', misses: 0, settings: s })).handover).toBeNull()
    const reply = await r.turn({ message: 'And on Sunday?', misses: 1, settings: s })
    expect(reply).toMatchObject({ handover: { rule: 'misses', reason: '2 answers in a row found nothing' }, answer: MESSAGE, found: false })
    expect((await r.turn({ message: 'And on Monday?', misses: 5, settings: { knowledge: ['help'] } })).handover).toBeNull()
    expect((await r.turn({ message: 'x', misses: 0, settings: { knowledge: ['help'], handover: { afterMisses: 1 } } })).handover).toEqual({ rule: 'misses', reason: 'the answer found nothing' })
  })
  it('misses: not when this answer found something', async () => {
    const r = rig(() => answer('It takes 5 days [1].'), { tools })
    expect((await r.turn({ message: 'refund?', misses: 4, settings: { knowledge: ['help'], handover: { afterMisses: 2 } } })).handover).toBeNull()
  })
  it('keeps the answer when the settings have no words for the handover', async () => {
    const r = rig(() => answer('It takes 5 days [1].'), { tools })
    expect(await r.turn({ message: 'I want to talk to a person', settings: { knowledge: ['help'], handover: { message: '' } } })).toMatchObject({ answer: 'It takes 5 days [1].', cites: [1], handover: { rule: 'asked' } })
  })
})

describe('the collections of the customer', () => {
  const listed = { bases: [{ name: 'acme-contracts', title: 'Contracts', customer: 'acme' }, { name: 'help', title: 'Help' }, { name: 'zeta-contracts', title: 'Contracts', customer: 'zeta' }, { name: 'acme-a', title: 'Notes', customer: 'acme' }] }
  const own = { found: true, passages: [passage('c1', 'Contract', 'The notice period is 30 days.')], searched: ['keyword'], warnings: [] }
  const all = { 'list-knowledge': () => listed, 'search-knowledge': search({ help: HELP, 'acme-contracts': own, 'zeta-contracts': own }) }

  it('are searched too when the settings say so, and only those of the customer of the run', async () => {
    const r = rig((_req, _key, n) => (n === 1 ? { action: 'tool', tool: 'search-knowledge', input: { base: 'zeta-contracts', question: 'notice' } } : answer('30 days [2].')), { tools: all, customer: 'acme' })
    const reply = await r.turn({ message: 'What is my notice period?', settings: { knowledge: ['help'], customerKnowledge: true } })
    expect(r.toolCalls.map((c) => [c.name, c.input.base])).toEqual([['list-knowledge', undefined], ['search-knowledge', 'help'], ['search-knowledge', 'acme-a'], ['search-knowledge', 'acme-contracts']])
    expect(reply.steps[0]).toEqual({ kind: 'tool', name: 'list-knowledge', detail: 'collections of the customer: acme-a, acme-contracts', found: 2 })
    expect(reply.sources.map((s) => s.base)).toEqual(['help', 'acme-contracts', 'help'])
    // the collection of another customer is not on the list, so the model is refused
    expect(steps(reply, 'tool')[1]).toEqual({ kind: 'tool', name: 'search-knowledge', detail: 'refused: the collection "zeta-contracts" is not one you may search; allowed: help, acme-a, acme-contracts' })
  })
  it('are not asked for when the run has no customer, or the settings do not say so', async () => {
    const r = rig(() => answer('x [1]'), { tools: all })
    await r.turn({ message: 'notice?', settings: { knowledge: ['help'], customerKnowledge: true } })
    const s = rig(() => answer('x [1]'), { tools: all, customer: 'acme' })
    await s.turn({ message: 'notice?', settings: { knowledge: ['help'] } })
    expect([...r.toolCalls, ...s.toolCalls].map((c) => c.name)).toEqual(['search-knowledge', 'search-knowledge'])
  })
  it('goes on with the named collections when the list cannot be read', async () => {
    const r = rig(() => answer('x [1]'), { tools: { 'search-knowledge': search({ help: HELP }), 'list-knowledge': () => { throw new Error('the knowledge service is away') } }, customer: 'acme' })
    const reply = await r.turn({ message: 'notice?', settings: { knowledge: ['help'], customerKnowledge: true } })
    expect(reply.steps[0]).toEqual({ kind: 'tool', name: 'list-knowledge', detail: 'failed: the knowledge service is away' })
    expect(reply.found).toBe(true)
  })

  const listKnowledge = tools.find((t) => t.name === 'list-knowledge')!
  const deps = (knowledge?: KnowledgeReader) => ({ knowledge, documents: {} as any, scope: { tenantId: 't', workflow: 'w', nodeId: 'n' } })
  it('the tool lists what the reader of the run may read, sorted, and nothing else', async () => {
    const reader: KnowledgeReader = { search: async () => NONE, bases: async () => [{ name: 'b', title: 'B', customer: 'acme' }, { name: 'a', title: 'A', customer: null as any, secret: 'x' } as any] }
    expect(await listKnowledge.call({ base: 'anything' }, deps(reader))).toEqual({ bases: [{ name: 'a', title: 'A' }, { name: 'b', title: 'B', customer: 'acme' }] })
  })
  it('the tool lists nothing when the knowledge service cannot list, and fails when there is none', async () => {
    expect(await listKnowledge.call({}, deps({ search: async () => NONE }))).toEqual({ bases: [] })
    await expect(listKnowledge.call({}, deps())).rejects.toThrow(/knowledge service/)
  })
})

describe('settings that come with the input', () => {
  it('stop the box in a run that is not a turn of a conversation, before anything is searched or asked', async () => {
    const r = rig(() => answer('It takes 5 days [1].'), { tools: { 'search-knowledge': search({ help: HELP }) }, chatTurn: false })
    await expect(r.turn({ message: 'How long does the refund of a card fee take?', settings: { knowledge: ['help'] } })).rejects.toThrow(/not taken from the input of a run/)
    expect(r.toolCalls).toEqual([])
    expect(r.calls).toEqual([])
  })
  it('are not needed there: the settings written in the workflow are used', async () => {
    const r = rig(() => answer('It takes 5 days [1].', { cites: [1] }), { tools: { 'search-knowledge': search({ help: HELP }) }, chatTurn: false })
    const reply = await r.turn({ message: 'How long does the refund of a card fee take?' }, { assistant: { knowledge: ['help'] } })
    expect(reply.found).toBe(true)
    expect(r.toolCalls.map((t) => t.input.base)).toEqual(['help'])
  })
})
