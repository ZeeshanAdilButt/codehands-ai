import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { platformFor, prepareWorkspaceForBlueprint, runBlueprintCase, seedBlueprint, type Platform } from '@ap/control-api'
import { viewFor } from '@ap/services'
import type { ModelRequest } from '@ap/ports'
import helpCenter from '../blueprints/help-center-assistant/index.ts'

/**
 * The help center chat on a real platform: the knowledge store, the assistant service, the run record, the queue and
 * the worker. Only the model is played by the script of the blueprint. What the cases of the blueprint cannot say is
 * checked here: what was set up, the settings measured against the defaults, what a customer is never shown, and the
 * count of answers that found nothing.
 */
let p: Platform
const T = 'demo'
const BASE = 'help-articles'
const CHAT = 'help-chat'
const run = (name: string) => runBlueprintCase(p, helpCenter, T, helpCenter.cases.find((c) => c.name.startsWith(name))!)
const ask = (message: string, conversation?: string) => p.assistants.ask(T, CHAT, { message, conversation, by: 'test' })
/** Every name of a field in a value, however deep. */
const fieldsOf = (value: unknown, into = new Set<string>()): Set<string> => {
  if (Array.isArray(value)) for (const v of value) fieldsOf(v, into)
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) fieldsOf(v, into.add(k))
  return into
}

beforeAll(async () => {
  p = await platformFor(helpCenter)
  await seedBlueprint(p, helpCenter, T)
}, 120000)
afterAll(() => p.close())

describe('help center assistant blueprint: what a workspace gets', () => {
  it('makes the collection as blueprint.yaml says: cut by heading, strict search, one workflow, open to other products', async () => {
    const base = await p.knowledge.get(T, BASE)
    expect(base.settings.chunk).toEqual({ by: 'headings', size: 800, overlap: 0 })
    expect(base.settings.search).toMatchObject({ methods: ['keyword', 'fuzzy'], take: 3, strictness: 'strict', rerank: null })
    expect(base).toMatchObject({ customer: null, access: { workflows: ['help-center-assistant'], readers: 'everyone' }, api: true, documents: 7 })
    // every section under a heading is one passage. Sorted here: the articles were all added in the same moment.
    const docs = await p.knowledge.documents(T, BASE)
    expect(docs.map((d) => [d.id, d.passages] as const).sort(([a], [b]) => a.localeCompare(b))).toEqual([['account', 2], ['delivery', 3], ['guarantee', 2], ['order-changes', 2], ['refunds', 2], ['returns', 3], ['subscription', 2]])
    expect(await p.knowledge.questions(T, BASE)).toHaveLength(10)
  })

  it('gives every article a web address a customer can be shown, on a domain that belongs to nobody', async () => {
    for (const d of await p.knowledge.documents(T, BASE)) expect(d.details.url, d.id).toBe(`https://help.fernhollow.example/${d.id}`)
  })

  it('makes the assistant on the workflow of the blueprint: quotes for the customer, both handover rules, the API switch on', async () => {
    const a = await p.assistants.get(T, CHAT)
    expect(a).toMatchObject({ title: 'Help center chat', workflow: 'help-center-assistant', revision: 1 })
    expect(a.settings).toMatchObject({
      knowledge: [BASE], customerKnowledge: false, tables: [], tools: [], grounded: true, api: true,
      show: { customer: 'quotes', admin: 'full' },
      handover: { whenAsked: true, afterMisses: 2, topics: [], to: 'the support team' },
    })
  })

  it('can be set up a second time: no second collection, article, question or assistant', async () => {
    const again = await seedBlueprint(p, helpCenter, T)
    expect(again.knowledge).toEqual([])
    expect(again.assistants).toEqual({ made: [], updated: [], waiting: [] })
    expect(await p.knowledge.documents(T, BASE)).toHaveLength(7)
    expect(await p.knowledge.questions(T, BASE)).toHaveLength(10)
    expect((await p.assistants.list(T)).map((a) => [a.name, a.revision])).toEqual([[CHAT, 1]])
  })

  it('as the console prepares a workspace: the collection at once, the assistant with the first call after the workflow is live', async () => {
    const W = 't-console'
    await p.services.admin.ensureTenant(W)
    const first = await prepareWorkspaceForBlueprint(p, helpCenter, W)
    expect((await p.knowledge.get(W, BASE)).api).toBe(true)
    expect(first.assistants.waiting).toEqual([{ name: CHAT, why: 'the workflow "help-center-assistant" is not live in this workspace yet' }])
    expect(await p.assistants.list(W)).toEqual([])
    await p.deployWorkflow(W, helpCenter.workflowYaml)
    expect((await prepareWorkspaceForBlueprint(p, helpCenter, W)).assistants.made).toEqual([CHAT])
    const r = await p.assistants.ask(W, CHAT, { message: 'When is the money paid back?', by: 'test' })
    expect(r.turn).toMatchObject({ status: 'done', text: 'We pay the money back within 5 working days after the item reached our warehouse [1].' })
  })

  it('as the console prepares a workspace: an assistant that a person removed is not made again', async () => {
    const W = 't-removed'
    await p.services.admin.ensureTenant(W)
    await prepareWorkspaceForBlueprint(p, helpCenter, W)
    await p.deployWorkflow(W, helpCenter.workflowYaml)
    expect((await prepareWorkspaceForBlueprint(p, helpCenter, W)).assistants).toEqual({ made: [CHAT], updated: [], waiting: [] })
    await p.assistants.remove(W, CHAT, 'a-person')
    // the console prepares the workspace again at every test run, deploy and move to live
    for (let i = 0; i < 2; i++) expect((await prepareWorkspaceForBlueprint(p, helpCenter, W)).assistants).toEqual({ made: [], updated: [], waiting: [], removed: [CHAT] })
    expect(await p.assistants.list(W)).toEqual([])
    // what was removed answered with the workflow of the blueprint. The same name under another workflow is another
    // assistant, as a folder made from this blueprint has it: it waits for its workflow like any other
    const under = { ...helpCenter, assistants: helpCenter.assistants.map((a) => ({ ...a, workflow: 'shop-help' })) }
    expect((await prepareWorkspaceForBlueprint(p, under, W)).assistants).toEqual({ made: [], updated: [], waiting: [{ name: CHAT, why: 'the workflow "shop-help" is not live in this workspace yet' }] })
    // setting the workspace up because somebody asked for it does make it again, and then nothing is left to say
    expect((await seedBlueprint(p, helpCenter, W)).assistants).toEqual({ made: [CHAT], updated: [], waiting: [] })
    expect((await prepareWorkspaceForBlueprint(p, helpCenter, W)).assistants).toEqual({ made: [], updated: [], waiting: [] })
  })

  it('as the console prepares a workspace: a removed assistant that a person made again by hand, and removed again, stays removed', async () => {
    const W = 't-removed-twice'
    await p.services.admin.ensureTenant(W)
    await prepareWorkspaceForBlueprint(p, helpCenter, W)
    await p.deployWorkflow(W, helpCenter.workflowYaml)
    await prepareWorkspaceForBlueprint(p, helpCenter, W)
    await p.assistants.remove(W, CHAT, 'a-person')
    await p.assistants.create(W, { name: CHAT, title: 'My own help chat', settings: { knowledge: [BASE] }, workflow: 'help-center-assistant' }, 'a-person')
    // it is there, so it is left as the person made it
    expect((await prepareWorkspaceForBlueprint(p, helpCenter, W)).assistants).toEqual({ made: [], updated: [], waiting: [] })
    expect((await p.assistants.get(W, CHAT)).title).toBe('My own help chat')
    await p.assistants.remove(W, CHAT, 'a-person')
    expect((await prepareWorkspaceForBlueprint(p, helpCenter, W)).assistants.removed).toEqual([CHAT])
  })
})

describe('help center assistant blueprint: why the settings', () => {
  it('finds the right article for all eight bench questions and stays silent on the two that no article answers, where the defaults do not', async () => {
    const defaults = { chunk: { by: 'headings' as const, size: 1200, overlap: 150 }, search: { methods: ['keyword' as const, 'fuzzy' as const], take: 4, strictness: 'normal' as const } }
    const r = await p.knowledge.bench(T, BASE, { a: {}, b: defaults, by: 'test' })
    expect(r.a).toMatchObject({ answerable: 8, unanswerable: 2, recall: 1, mrr: 1, silent: 1, passages: 16 })
    // the defaults find the articles too, and hand over passages for both questions that nothing answers
    expect(r.b).toMatchObject({ recall: 1, mrr: 1, silent: 0 })
    const handed = (side: 'a' | 'b') => r.questions.reduce((n, q) => n + q[side].passages, 0)
    // fewer passages of other articles reach the model: less that a wrong answer could be made of
    expect([handed('a'), handed('b')]).toEqual([15, 32])
  })

  it('counts a word with a typing mistake as the word it is closest to', async () => {
    const both = await p.knowledge.search(T, BASE, 'I forgot my pasword')
    const wordsOnly = await p.knowledge.search(T, BASE, 'I forgot my pasword', { methods: ['keyword'] })
    expect(both.passages.map((x) => x.id)).toEqual(['account#1'])
    expect(both.passages[0]!.match).toBeGreaterThan(wordsOnly.passages[0]?.match ?? 0)
  })

  it('cannot keep out a passage that shares most words with a question it does not answer: the model has to say so', async () => {
    // the articles say how to pause and cancel, not how to change the coffee. The search still hands the passages over.
    const r = await p.knowledge.search(T, BASE, 'Can I change the coffee in my subscription?')
    expect(r.passages.map((x) => x.document)).toEqual(['subscription', 'subscription'])
  })
})

describe('help center assistant blueprint: a turn', () => {
  it('shows a customer the passage and the link of the article, and nothing of how it was found', async () => {
    const r = await run('a question an article answers')
    expect(r.problems).toEqual([])
    const { customer, admin } = r.chat!
    expect(customer.sources).toEqual([{ n: 1, title: 'Sending an item back', heading: 'How long you have', page: 1, link: 'https://help.fernhollow.example/returns', quote: 'You can send an item back within 30 days of the day it arrived. It must be unused and in its box.' }])
    expect([...fieldsOf(customer)].sort()).toEqual(['at', 'handedOver', 'heading', 'id', 'link', 'n', 'page', 'quote', 'role', 'sources', 'status', 'text', 'title'])
    // the client's own people see the same turn with the search behind it
    for (const f of ['runId', 'found', 'question', 'cites', 'steps', 'cost', 'match', 'by', 'document', 'base']) expect(fieldsOf(admin).has(f), f).toBe(true)
    expect(admin.sources!.map((s) => s.id)).toEqual(['returns#1', 'returns#2'])
    // the best passage is clearly ahead of the second, so the number the case pins does not rest on chance
    expect(admin.sources![0]!.match - admin.sources![1]!.match).toBeGreaterThan(0.1)
  })

  it('with show.customer set to titles or none, the same turn loses the quote, then the sources and the marks', async () => {
    const r = await run('a question an article answers')
    const c = await p.assistants.conversation(T, r.chat!.conversation.id)
    const turn = c.turns.find((t) => t.role === 'assistant')!
    const as = (customer: 'titles' | 'none') => viewFor({ ...c.settings, show: { ...c.settings.show, customer } }, 'customer', turn)
    expect(as('titles').sources).toEqual([{ n: 1, title: 'Sending an item back', link: 'https://help.fernhollow.example/returns' }])
    expect(as('none')).toMatchObject({ text: 'You can send an item back within 30 days of the day it arrived. It must be unused and in its box.' })
    expect(as('none').sources).toBeUndefined()
  })

  it('hands over at the second answer in a row that found nothing, never tells the customer why, and counts again after the person answered', async () => {
    const one = await ask('Do you sell gift cards?')
    expect(one.turn.reply).toMatchObject({ found: false, handover: null })
    expect(one.conversation.status).toBe('open')
    const id = one.conversation.id

    const two = await ask('Do you deliver on a Saturday?', id)
    expect(two.turn.reply).toMatchObject({ found: false, handover: { rule: 'misses', reason: '2 answers in a row found nothing' } })
    expect(two.conversation.status).toBe('waiting-person')
    const seen = viewFor(two.settings, 'customer', two.turn)
    expect(seen).toMatchObject({ handedOver: true, text: 'I have passed this to the support team. They will answer here.' })
    expect(JSON.stringify(seen)).not.toMatch(/in a row|misses|found nothing/)

    // the support team finds the question in the review queue, with the reason, and answers it
    const review = (await p.services.runs.openReviews(T)).find((x) => x.runId === two.turn.runId)!
    expect(review).toBeDefined()
    await p.services.runs.answerReview(T, review.id, { decision: 'approved', comment: 'We deliver from Monday to Friday.' }, { voter: 'support team' })
    await p.worker.drain()
    const after = await p.assistants.conversation(T, id)
    expect(after.conversation.status).toBe('open')
    expect(after.turns.map((t) => [t.role, t.text])).toEqual([
      ['customer', 'Do you sell gift cards?'],
      ['assistant', 'I could not find this in our help articles. You can ask for a person, and the support team will answer here.'],
      ['customer', 'Do you deliver on a Saturday?'],
      ['assistant', 'I have passed this to the support team. They will answer here.'],
      ['person', 'We deliver from Monday to Friday.'],
    ])

    // one more miss is the first of a new count
    const three = await ask('Do you sell gift cards?', id)
    expect(three.turn.reply).toMatchObject({ found: false, handover: null })
    expect(three.conversation.status).toBe('open')
  })

  it('an answer that found something ends the count of misses', async () => {
    const one = await ask('Do you sell gift cards?')
    const id = one.conversation.id
    expect((await ask('When is the money paid back?', id)).turn.reply).toMatchObject({ found: true, cites: [1] })
    const three = await ask('Do you deliver on a Saturday?', id)
    expect(three.turn.reply).toMatchObject({ found: false, handover: null })
    expect(three.conversation.status).toBe('open')
  })
})

describe('help center assistant blueprint: the scripted model', () => {
  it('plays only the turns of its own assistant, so another blueprint on the same server keeps its own', async () => {
    await run('a follow-up is understood')
    const mine = p.fake.calls.find((c) => c.meta?.promptKey === 'assistant.answer' && /The message of the customer:\nHow many days do I have to send an item back\?/.test(c.prompt))!
    const declined = { error: 'the demo model does not know this prompt' }
    expect(await helpCenter.fakeModel(mine)).toMatchObject({ action: 'answer', found: true })
    // the same question to an assistant that searches another collection
    const other: ModelRequest = { ...mine, prompt: mine.prompt.replace('on the collections: help-articles', 'on the collections: other-articles') }
    expect(other.prompt).not.toBe(mine.prompt)
    expect(await helpCenter.fakeModel(other)).toEqual(declined)
    // a follow-up is played only when the message and the conversation before it are the ones of its case
    const follow = p.fake.calls.find((c) => c.meta?.promptKey === 'assistant.rewrite' && /And express\?/.test(c.prompt))!
    expect(await helpCenter.fakeModel(follow)).toEqual({ question: 'How long does express delivery take?' })
    expect(await helpCenter.fakeModel({ ...follow, prompt: follow.prompt.replace('How long does standard delivery take?', 'Which plan do I have?') })).toEqual(declined)
    expect(await helpCenter.fakeModel({ ...follow, prompt: follow.prompt.replace('And express?', 'And the other one?') })).toEqual(declined)
  })
})
