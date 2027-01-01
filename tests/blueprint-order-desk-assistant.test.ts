import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { platformFor, prepareWorkspaceForBlueprint, runBlueprintCase, seedBlueprint, type Platform } from '@ap/control-api'
import type { ModelRequest } from '@ap/ports'
import orderDesk, { ORDER_TABLE, SAMPLE_ORDERS } from '../blueprints/order-desk-assistant/index.ts'

/**
 * The order desk chat on a real platform: the knowledge store, the data tables of a workspace, the assistant service,
 * the run record, the queue and the worker. Only the model is played by the script of the blueprint. What the cases
 * of the blueprint cannot say is checked here: the order list that `setup` makes, the settings measured against the
 * defaults, what of an order a customer is shown, and who may read what was agreed with one customer.
 */
let p: Platform
const T = 'demo'
const PAGES = 'shipping-returns'
const TERMS = 'harbor-cafe-terms'
const DESK = 'order-desk'
const run = (name: string) => runBlueprintCase(p, orderDesk, T, orderDesk.cases.find((c) => c.name.startsWith(name))!)
const ask = (message: string, customer?: string) => p.assistants.ask(T, DESK, { message, customer, by: 'test' })
const orders = async (tenant: string, env: 'live' | 'staging') => (await p.services.clientTables.rows(tenant, env).find(ORDER_TABLE)).rows
/** Every name of a field in a value, however deep. */
const fieldsOf = (value: unknown, into = new Set<string>()): Set<string> => {
  if (Array.isArray(value)) for (const v of value) fieldsOf(v, into)
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) fieldsOf(v, into.add(k))
  return into
}
/** The steps of the assistant turn of a conversation, as the client's own people see them. */
const stepsOf = (reply: unknown) => (reply as { steps: { kind: string; name: string; detail: string; found?: number }[] }).steps

beforeAll(async () => {
  p = await platformFor(orderDesk)
  await seedBlueprint(p, orderDesk, T)
}, 120000)
afterAll(() => p.close())

describe('order desk assistant blueprint: what a workspace gets', () => {
  it('makes the pages as blueprint.yaml says: cut by heading, strict search, one workflow, closed to other products', async () => {
    const base = await p.knowledge.get(T, PAGES)
    expect(base.settings.chunk).toEqual({ by: 'headings', size: 900, overlap: 0 })
    expect(base.settings.search).toMatchObject({ methods: ['keyword', 'fuzzy'], take: 3, strictness: 'strict', rerank: null })
    expect(base).toMatchObject({ customer: null, access: { workflows: ['order-desk-assistant'], readers: 'everyone' }, api: false, documents: 7 })
    // every rule under a heading is one passage. Sorted here: the pages were all added in the same moment.
    const docs = await p.knowledge.documents(T, PAGES)
    expect(docs.map((d) => [d.id, d.passages] as const).sort(([a], [b]) => a.localeCompare(b))).toEqual([['damaged-goods', 2], ['delivery-day', 2], ['invoices', 2], ['order-changes', 2], ['order-status', 2], ['returns', 4], ['shipping', 3]])
    expect(await p.knowledge.questions(T, PAGES)).toHaveLength(11)
  })

  it('makes the collection of one customer, with the default settings', async () => {
    const terms = await p.knowledge.get(T, TERMS)
    expect(terms).toMatchObject({ customer: 'harbor-cafe', api: false, documents: 1 })
    expect(terms.settings.chunk).toEqual({ by: 'headings', size: 1200, overlap: 150 })
    expect(terms.settings.search).toMatchObject({ methods: ['keyword', 'fuzzy'], take: 4, strictness: 'normal' })
  })

  it('makes the order list as a data table of the workspace, with the same made-up orders for live and for staging', async () => {
    for (const env of ['live', 'staging'] as const) {
      const rows = await orders(T, env)
      expect(rows.map((r) => r.order_no)).toEqual(['QM-20417', 'QM-20418', 'QM-20419', 'QM-20420'])
      expect(rows[0]).toEqual({ order_no: 'QM-20417', customer: 'harbor-cafe', postcode: '40210', status: 'shipped', placed_on: '2026-11-02', shipped_on: '2026-11-04', carrier: 'Norvik Freight', tracking: 'NF-88231', items: '4 bar stools, 1 counter shelf' })
    }
    // the rows of one workspace are not the rows of another
    await p.services.admin.ensureTenant('t-other')
    await expect(orders('t-other', 'live')).rejects.toThrow(/no data table "desk_orders"/)
  })

  it('makes the assistant on the workflow of the blueprint: the pages, the order list, the collections of the customer, no API', async () => {
    const a = await p.assistants.get(T, DESK)
    expect(a).toMatchObject({ title: 'Order desk chat', workflow: 'order-desk-assistant', revision: 1 })
    expect(a.settings).toMatchObject({
      knowledge: [PAGES], customerKnowledge: true, tables: [ORDER_TABLE], tools: [], grounded: true, api: false,
      show: { customer: 'titles', admin: 'full' },
      handover: { whenAsked: true, afterMisses: 0, topics: ['damaged', 'complaint'], to: 'the order desk lead' },
    })
  })

  it('can be set up a second time: nothing is made twice, and an order that was changed since stays changed', async () => {
    await p.services.clientTables.rows(T, 'staging').update(ORDER_TABLE, { order_no: 'QM-20420' }, { status: 'packed' })
    const again = await seedBlueprint(p, orderDesk, T)
    expect(again.knowledge).toEqual([])
    expect(again.assistants).toEqual({ made: [], updated: [], waiting: [] })
    expect(await p.knowledge.documents(T, PAGES)).toHaveLength(7)
    expect((await p.assistants.list(T)).map((a) => [a.name, a.revision])).toEqual([[DESK, 1]])
    const staging = await orders(T, 'staging')
    expect(staging).toHaveLength(SAMPLE_ORDERS.length)
    expect(staging.find((r) => r.order_no === 'QM-20420')!.status).toBe('packed')
    expect((await orders(T, 'live')).find((r) => r.order_no === 'QM-20420')!.status).toBe('received')
  })

  it('as the console prepares a workspace: the order list at once, the assistant with the first call after the workflow is live', async () => {
    const W = 't-console'
    await p.services.admin.ensureTenant(W)
    const first = await prepareWorkspaceForBlueprint(p, orderDesk, W)
    expect(await orders(W, 'live')).toHaveLength(4)
    expect(first.assistants.waiting.map((w) => w.name)).toEqual([DESK])
    expect(await p.assistants.list(W)).toEqual([])
    await p.deployWorkflow(W, orderDesk.workflowYaml)
    // the console calls it again with every test it starts: the second call makes the assistant and no second order
    expect((await prepareWorkspaceForBlueprint(p, orderDesk, W)).assistants.made).toEqual([DESK])
    expect(await orders(W, 'live')).toHaveLength(4)
    const r = await p.assistants.ask(W, DESK, { message: 'Where is my order QM-20420? The postcode is 40155.', by: 'test' })
    expect(r.turn).toMatchObject({ status: 'done', text: 'Order QM-20420 is received and not packed yet. Received means that we have the order [1].' })
  })
})

describe('order desk assistant blueprint: why the settings', () => {
  it('finds the right page for all nine bench questions and stays silent on the two that no page answers, where the defaults do not', async () => {
    const defaults = { chunk: { by: 'headings' as const, size: 1200, overlap: 150 }, search: { methods: ['keyword' as const, 'fuzzy' as const], take: 4, strictness: 'normal' as const } }
    const r = await p.knowledge.bench(T, PAGES, { a: {}, b: defaults, by: 'test' })
    expect(r.a).toMatchObject({ answerable: 9, unanswerable: 2, recall: 1, mrr: 1, silent: 1, passages: 17 })
    // the defaults find the pages too, one of them not first, and hand over a passage for both questions that nothing answers
    expect(r.b).toMatchObject({ recall: 1, silent: 0 })
    expect(r.b.mrr).toBeCloseTo(8.5 / 9, 12)
    const handed = (side: 'a' | 'b') => r.questions.reduce((n, q) => n + q[side].passages, 0)
    // fewer rules of other pages reach the model: less that a wrong answer could be made of
    expect([handed('a'), handed('b')]).toEqual([14, 29])
  })

  it('counts a word with a typing mistake as the word it is closest to', async () => {
    const both = await p.knowledge.search(T, PAGES, 'What does it cost to ship a palet?')
    const wordsOnly = await p.knowledge.search(T, PAGES, 'What does it cost to ship a palet?', { methods: ['keyword'] })
    expect(both.passages[0]!.id).toBe('shipping#2')
    expect(both.passages[0]!.match).toBeGreaterThan(wordsOnly.passages.find((x) => x.id === 'shipping#2')?.match ?? 0)
  })

  it('a message about one order finds no page, so the order list and a second search are what the answer rests on', async () => {
    expect((await p.knowledge.search(T, PAGES, 'Where is my order QM-20417? The postcode is 40210.')).passages).toEqual([])
    // the search the assistant makes after it read the order
    const meaning = await p.knowledge.search(T, PAGES, 'What does the status shipped mean?')
    expect(meaning.passages.map((x) => [x.id, x.match])).toEqual([['order-status#2', 1]])
  })

  it('cannot keep out a passage that shares most words with a question it does not answer: the model has to say so', async () => {
    // the page gives the price of a pallet and says nothing about other countries. The search still hands it over.
    const r = await p.knowledge.search(T, PAGES, 'What does it cost to ship a pallet abroad?')
    expect(r.passages.map((x) => x.id)).toEqual(['shipping#2'])
  })
})

describe('order desk assistant blueprint: an order', () => {
  it('shows a customer the status and the title of the page, and nothing else of the row or of how it was found', async () => {
    const r = await run('an order is read from the order list')
    expect(r.problems).toEqual([])
    const { customer, admin } = r.chat!
    expect(customer.sources).toEqual([{ n: 1, title: 'Where is my order' }])
    expect([...fieldsOf(customer)].sort()).toEqual(['at', 'handedOver', 'id', 'n', 'role', 'sources', 'status', 'text', 'title'])
    // the row of the order list holds the buyer, the items and the postcode. None of it is in what the customer gets.
    const seen = JSON.stringify(customer)
    for (const kept of ['harbor-cafe', 'bar stools', 'counter shelf', '40210', ORDER_TABLE, 'table-find']) expect(seen, kept).not.toContain(kept)
    // the client's own people see the step that read the order list, with what was asked and what came back
    const lookup = admin.steps!.find((s) => s.name === 'table-find')!
    expect(lookup).toMatchObject({ kind: 'tool', found: 1 })
    expect(lookup.detail).toContain('"where":{"order_no":"QM-20417","postcode":"40210"}')
    expect(lookup.detail).toContain('4 bar stools, 1 counter shelf')
  })

  it('asks the order list with the order number and the postcode together, in every case that asks it', async () => {
    const lookups: string[] = []
    for (const c of orderDesk.cases) {
      const r = await runBlueprintCase(p, orderDesk, T, c)
      expect(r.problems, c.name).toEqual([])
      lookups.push(...(r.chat?.admin.steps ?? []).filter((s) => s.name === 'table-find').map((s) => s.detail ?? ''))
    }
    expect(lookups).toHaveLength(4)
    for (const l of lookups) expect(l).toMatch(/"where":\{"order_no":"QM-\d{5}","postcode":"\d{5}"\}/)
  })

  it('tells a wrong postcode and an order that does not exist in the same words', async () => {
    const wrong = await ask('Where is my order QM-20417? The postcode is 40999.')
    const none = await ask('Where is my order QM-99999? The postcode is 40210.')
    expect(wrong.turn.reply).toMatchObject({ found: false, cites: [] })
    expect(none.turn.text).toBe(wrong.turn.text)
    expect(wrong.turn.text).not.toMatch(/shipped|Norvik|NF-88231/)
    expect(stepsOf(wrong.turn.reply).find((s) => s.name === 'table-find')).toMatchObject({ found: 0 })
  })
})

describe('order desk assistant blueprint: what was agreed with one customer', () => {
  it('is searched only in the conversations of that customer, and the model of another conversation is not told that it exists', async () => {
    // each turn with the prompts its model calls were given
    const given = new Map<unknown, string[]>()
    const asked = async (customer?: string) => {
      const from = p.fake.calls.length
      const r = await ask('How long do I have to return goods?', customer)
      given.set(r, p.fake.calls.slice(from).filter((c) => c.meta?.promptKey === 'assistant.answer').map((c) => c.prompt))
      return r
    }
    const harbor = await asked('harbor-cafe')
    const birch = await asked('birch-studio')
    const nobody = await asked()
    expect(harbor.turn.text).toBe('Harbor Cafe may return unopened goods within 60 days of delivery, as agreed [2].')
    for (const other of [birch, nobody]) {
      expect(other.turn.text).toBe('You can return goods within 30 days of delivery. They must be unopened and in their first packaging [1].')
      expect(stepsOf(other.turn.reply).filter((s) => s.kind === 'search').map((s) => s.name)).toEqual([PAGES])
    }
    expect(stepsOf(harbor.turn.reply).filter((s) => s.kind === 'search').map((s) => s.name)).toEqual([PAGES, TERMS])
    // a conversation with no customer does not even look for collections of a customer
    expect(stepsOf(nobody.turn.reply).some((s) => s.name === 'list-knowledge')).toBe(false)

    // what each model call was given: the passage and the name of the collection reach the model of Harbor Cafe only
    const forHarbor = given.get(harbor)!
    expect(forHarbor).toHaveLength(1)
    expect(forHarbor[0]).toContain('within 60 days of delivery')
    expect(forHarbor[0]).toContain(TERMS)
    for (const other of [birch, nobody]) {
      const prompts = given.get(other)!
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).not.toContain('60 days')
      expect(prompts[0]).not.toContain(TERMS)
    }
  })
})

describe('order desk assistant blueprint: a person', () => {
  it('a topic that goes to a person is decided in code: the script does not know the word "complaint"', async () => {
    const r = await ask('I want to make a complaint about the driver')
    expect(r.turn.reply).toMatchObject({ handover: { rule: 'topic', reason: 'the question is about "complaint"' } })
    expect(r.turn.text).toBe('I have passed this to the order desk. A colleague will answer here.')
    expect(r.conversation.status).toBe('waiting-person')

    // the order desk lead finds it in the review queue and answers, and the answer is a turn of the conversation
    const review = (await p.services.runs.openReviews(T)).find((x) => x.runId === r.turn.runId)!
    expect(review).toBeDefined()
    await p.services.runs.answerReview(T, review.id, { decision: 'approved', comment: 'I am sorry to hear that. On which day was the delivery?' }, { voter: 'order desk lead' })
    await p.worker.drain()
    const after = await p.assistants.conversation(T, r.conversation.id)
    expect(after.conversation.status).toBe('open')
    expect(after.turns.map((t) => [t.role, t.text])).toEqual([
      ['customer', 'I want to make a complaint about the driver'],
      ['assistant', 'I have passed this to the order desk. A colleague will answer here.'],
      ['person', 'I am sorry to hear that. On which day was the delivery?'],
    ])
  })

  it('a miss does not hand over here, however many in a row: this assistant hands over on request and by topic', async () => {
    const one = await ask('Do you rent out forklifts?')
    const two = await p.assistants.ask(T, DESK, { message: 'Do you deliver on a public holiday?', conversation: one.conversation.id, by: 'test' })
    expect(two.turn.reply).toMatchObject({ found: false, handover: null })
    expect(two.conversation.status).toBe('open')
  })
})

describe('order desk assistant blueprint: the scripted model', () => {
  it('plays only the turns of its own assistant, so another blueprint on the same server keeps its own', async () => {
    await run('a follow-up with the postcode')
    await run('a page answers a question about shipping')
    const mine = p.fake.calls.find((c) => c.meta?.promptKey === 'assistant.answer' && /The message of the customer:\nHow much does it cost to ship a pallet\?/.test(c.prompt))!
    const declined = { error: 'the demo model does not know this prompt' }
    expect(await orderDesk.fakeModel(mine)).toMatchObject({ action: 'answer', found: true })
    // the same question to an assistant that reads another table, and to one that searches another collection
    const otherTable: ModelRequest = { ...mine, prompt: mine.prompt.replace(`on the tables: ${ORDER_TABLE}`, 'on the tables: orders') }
    const otherPages: ModelRequest = { ...mine, prompt: mine.prompt.replace(`on the collections: ${PAGES}`, 'on the collections: other-pages') }
    for (const other of [otherTable, otherPages]) {
      expect(other.prompt).not.toBe(mine.prompt)
      expect(await orderDesk.fakeModel(other)).toEqual(declined)
    }
    // a follow-up is played only when the message and the conversation before it are the ones of its case
    const follow = p.fake.calls.find((c) => c.meta?.promptKey === 'assistant.rewrite' && /The postcode is 40318/.test(c.prompt))!
    expect(await orderDesk.fakeModel(follow)).toEqual({ question: 'Where is my order QM-20418? The postcode of the delivery address is 40318.' })
    expect(await orderDesk.fakeModel({ ...follow, prompt: follow.prompt.replace('Where is my order QM-20418?', 'Which plan do I have?') })).toEqual(declined)
    expect(await orderDesk.fakeModel({ ...follow, prompt: follow.prompt.replace('The postcode is 40318', 'And the other one?') })).toEqual(declined)
  })
})
