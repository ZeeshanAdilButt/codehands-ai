import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { assistantPrompts } from '@ap/components'
import { createPlatform, type Platform } from '@ap/control-api'
import type { AssistantTurnInput, ConversationTurn, ModelProvider, ModelRequest } from '@ap/ports'
import { AssistantService, viewFor } from '@ap/services'
import { T } from './helpers.ts'

/**
 * Assistants and their conversations on a real platform: real collections of documents, the run record, the queue and
 * the worker. Only the model is a stand-in that plays what a test tells it to. The last test walks every turn the
 * others made and looks at what a customer would be shown of it.
 */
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
const answer = (text: string, more: Record<string, unknown> = {}) => ({ action: 'answer', answer: text, found: true, ...more })
const rewrites = (r: ModelRequest) => r.meta?.promptKey === 'assistant.rewrite'
const BY = 'dana@client.test'
const ask = (name: string, message: string, more: { conversation?: string; customer?: string } = {}) => p.assistants.ask(T, name, { message, by: BY, ...more })
const run = async (id: string) => (await p.services.runs.get(T, id))!
const inputOf = async (turn: ConversationTurn) => (await run(turn.runId!)).run.input as AssistantTurnInput
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** The service as a process with no worker of its own has it: it only waits, and somebody else works. */
const waiting = (waitMs: number) => new AssistantService({ ...p.assistants.deps, kick: undefined, waitMs, pollMs: 10 })
/** Every conversation the tests made, for the walk at the end. */
const made = new Set<string>()
const keep = <R extends { conversation: { id: string } }>(r: R): R => (made.add(r.conversation.id), r)

beforeAll(async () => {
  p = await createPlatform({ extraProviders: [script], worker: { retryInMs: 0 } })
  await p.services.admin.ensureTenant(T)
  await p.services.admin.ensureTenant('t2')
  await p.knowledge.create(T, { title: 'Help' }, 'me')
  // ids that are in no title and no text, so a test can look for them in what a customer is shown
  await p.knowledge.add(T, 'help', { id: 'zq-doc-card', title: 'Card', data: 'The refund of a card fee takes 5 days.' }, 'me')
  await p.knowledge.add(T, 'help', { id: 'zq-doc-loan', title: 'Loan', data: 'The refund of a loan fee takes 9 days.' }, 'me')
}, 120000)
afterAll(() => p.close())

describe('an assistant', () => {
  it('is made with its own workflow, live, and with the prompts of the box where the workspace had none', async () => {
    // the client wrote this one already: it is not put back to the first version
    await p.services.prompts.addVersion(T, 'assistant.rewrite', `${assistantPrompts['assistant.rewrite']}\nKeep it short.`, { by: 'dana', label: 'live' })
    const a = await p.assistants.create(T, { title: 'Help', settings: { knowledge: ['help'], model: 'script' } }, BY)
    expect(a).toMatchObject({ name: 'help', title: 'Help', workflow: 'assistant-help', revision: 1 })
    // what was not named has its default
    expect(a.settings).toMatchObject({ knowledge: ['help'], model: 'script', grounded: true, history: 6, show: { customer: 'titles', admin: 'full' }, handover: { whenAsked: true, afterMisses: 0 } })
    const live = (await p.services.deployments.labels(T, 'assistant-help')).live!
    const bundle = (await p.services.deployments.get(T, live.bundleId))!
    expect(Object.fromEntries(Object.entries(bundle.ir.nodes).map(([id, n]) => [id, n.use]))).toEqual({ message: 'triggers/chat', answer: 'agents/assistant', handover: 'decisions/rules', person: 'reviews/person' })
    expect(bundle.ir.edges).toEqual([{ from: 'message', port: 'default', to: 'answer' }, { from: 'answer', port: 'default', to: 'handover' }, { from: 'handover', port: 'yes', to: 'person' }])
    expect(bundle.ir.nodes.person!.config).toMatchObject({ who: 'a person' })
    expect((await p.services.prompts.versions(T, 'assistant.answer')).map((v) => [v.version, v.labels])).toEqual([[1, ['live']]])
    expect((await p.services.prompts.versions(T, 'assistant.rewrite'))).toHaveLength(1)
    expect((await p.services.prompts.versions(T, 'assistant.rewrite'))[0]!.text).toContain('Keep it short.')
    expect(await p.assistants.list(T)).toHaveLength(1)
    expect(await p.assistants.list('t2')).toEqual([])
    await expect(p.assistants.get('t2', 'help')).rejects.toThrow(/no assistant "help"/)
  })

  it('refuses a second one of the same name, a name that cannot be part of a workflow name, and settings that are wrong', async () => {
    await expect(p.assistants.create(T, { title: 'Help' })).rejects.toThrow(/already an assistant "help"/)
    await expect(p.assistants.create(T, { name: 'Front Desk', title: 'Front desk' })).rejects.toThrow(/cannot be the name/)
    await expect(p.assistants.create(T, { title: '  ' })).rejects.toThrow(/Give the assistant a title/)
    await expect(p.assistants.create(T, { title: 'Odd', settings: { history: -1 } })).rejects.toThrow()
    await expect(p.assistants.get(T, 'odd')).rejects.toThrow(/no assistant/)
    // nothing of it was deployed
    expect(await p.services.deployments.labels(T, 'assistant-odd')).toEqual({})
  })

  it('changes only the settings a change names, and deploys again when another person is asked', async () => {
    const before = (await p.services.deployments.labels(T, 'assistant-help')).live!.bundleId
    const a = await p.assistants.update(T, 'help', { settings: { show: { customer: 'quotes' }, handover: { topics: ['complaints'] } } }, BY)
    expect(a.revision).toBe(2)
    expect(a.settings).toMatchObject({ knowledge: ['help'], model: 'script', show: { customer: 'quotes', admin: 'full' }, handover: { topics: ['complaints'], whenAsked: true, message: 'I have passed this to a person. They will answer here.' } })
    expect((await p.services.deployments.labels(T, 'assistant-help')).live!.bundleId).toBe(before)
    const b = await p.assistants.update(T, 'help', { title: 'Help desk', settings: { handover: { to: 'the support lead' } } }, BY)
    expect(b).toMatchObject({ title: 'Help desk', revision: 3, settings: { show: { customer: 'quotes' }, handover: { to: 'the support lead', topics: ['complaints'] } } })
    const after = (await p.services.deployments.labels(T, 'assistant-help')).live!.bundleId
    expect(after).not.toBe(before)
    expect((await p.services.deployments.get(T, after))!.ir.nodes.person!.config).toMatchObject({ who: 'the support lead' })
    await expect(p.assistants.update(T, 'help', { settings: { maxSteps: 99 } })).rejects.toThrow()
    expect((await p.assistants.get(T, 'help')).revision).toBe(3)
    // asked for by name, its own workflow is deployed again: that is how it takes up a prompt that was changed since
    expect((await p.assistants.update(T, 'help', { workflow: null })).workflow).toBe('assistant-help')
    expect((await p.services.deployments.labels(T, 'assistant-help')).live!.bundleId).not.toBe(after)
  })
})

describe('a message', () => {
  let conversation = ''

  it('is a run of the assistant\'s workflow, and its answer, sources and cost are read from that run', async () => {
    play = () => answer('A card fee is refunded in 5 days [1].', { cites: [1] })
    asked = 0
    const r = keep(await ask('help', 'How long does the refund of a card fee take?'))
    conversation = r.conversation.id
    expect(r.conversation).toMatchObject({ assistant: 'help', status: 'open', turns: 2, startedBy: BY })
    expect(r.turn).toMatchObject({ n: 2, role: 'assistant', status: 'done', text: 'A card fee is refunded in 5 days [1].', cost: { usd: 0.01, tokensIn: 400, tokensOut: 40 } })
    expect(r.turn.reply).toMatchObject({ found: true, cites: [1], handover: null })
    expect(r.turn.reply!.sources[0]).toMatchObject({ n: 1, base: 'help', document: 'zq-doc-card', title: 'Card' })
    expect(r.turn.handover).toBeUndefined()
    const v = await run(r.turn.runId!)
    expect(v.run).toMatchObject({ workflow: 'assistant-help', status: 'finished', trigger: 'chat', mode: 'live', costUsd: 0.01 })
    // the run started with the settings of the assistant as they were, the conversation, and no earlier turns
    expect(v.run.input).toMatchObject({ assistant: 'help', conversation, message: 'How long does the refund of a card fee take?', history: [], misses: 0, settings: { knowledge: ['help'], show: { customer: 'quotes' } } })
    expect(v.nodes.map((n) => n.nodeId)).toEqual(['message', 'answer', 'handover'])
    expect(asked).toBe(1)
    const c = await p.assistants.conversation(T, conversation)
    expect(c.turns.map((t) => [t.n, t.role, t.status, t.text])).toEqual([[1, 'customer', 'done', 'How long does the refund of a card fee take?'], [2, 'assistant', 'done', 'A card fee is refunded in 5 days [1].']])
    expect(c.turns[0]).toMatchObject({ by: BY })
    expect(c.turns[0]!.runId).toBeUndefined()
  })

  it('takes the earlier turns with it, so a follow-up is understood', async () => {
    let shown = ''
    play = (req) => {
      if (!rewrites(req)) return answer('It takes 9 days [1].', { cites: [1] })
      shown = req.prompt ?? ''
      return { question: 'How long does the refund of a loan fee take?' }
    }
    const r = await ask('help', 'And for a loan?', { conversation })
    expect(r.conversation).toMatchObject({ id: conversation, turns: 4 })
    expect(r.turn).toMatchObject({ n: 4, status: 'done', text: 'It takes 9 days [1].' })
    expect(r.turn.reply).toMatchObject({ question: 'How long does the refund of a loan fee take?' })
    expect(r.turn.reply!.sources[0]).toMatchObject({ document: 'zq-doc-loan' })
    expect((await inputOf(r.turn)).history).toEqual([{ role: 'customer', text: 'How long does the refund of a card fee take?' }, { role: 'assistant', text: 'A card fee is refunded in 5 days [1].' }])
    expect(shown).toContain('How long does the refund of a card fee take?')
    expect(shown).toContain('A card fee is refunded in 5 days')
  })

  it('shows the model only as many earlier turns as the settings say', async () => {
    await p.assistants.update(T, 'help', { settings: { history: 1 } })
    play = (req) => (rewrites(req) ? { question: 'How long does the refund of a card fee take?' } : answer('5 days [1].', { cites: [1] }))
    const r = await ask('help', 'And the card again?', { conversation })
    expect((await inputOf(r.turn)).history).toEqual([{ role: 'assistant', text: 'It takes 9 days [1].' }])
    await p.assistants.update(T, 'help', { settings: { history: 6 } })
  })

  it('keeps the settings of the day with the run, whatever the assistant is changed to later', async () => {
    const first = (await p.assistants.conversation(T, conversation)).turns[1]!
    await p.assistants.update(T, 'help', { settings: { nothingFound: 'Not in our help pages.' } })
    expect((await inputOf(first)).settings.nothingFound).toBe('I could not find this in what I am allowed to read.')
    play = () => answer('The moon is far away.')
    const r = keep(await ask('help', 'xylophone zeppelin'))
    expect(r.turn).toMatchObject({ status: 'done', text: 'Not in our help pages.', reply: { found: false, cites: [] } })
    expect((await inputOf(r.turn)).settings.nothingFound).toBe('Not in our help pages.')
  })

  it('counts the answers in a row that found nothing, and hands over when the settings say so', async () => {
    await p.assistants.update(T, 'help', { settings: { handover: { afterMisses: 2 } } })
    play = () => answer('I do not know.', { found: false })
    const one = keep(await ask('help', 'xylophone zeppelin'))
    expect(one.turn).toMatchObject({ reply: { found: false, handover: null } })
    expect((await inputOf(one.turn)).misses).toBe(0)
    const two = await ask('help', 'quokka marimba', { conversation: one.conversation.id })
    expect((await inputOf(two.turn)).misses).toBe(1)
    expect(two.turn).toMatchObject({ status: 'done', handover: 'open', text: 'I have passed this to a person. They will answer here.', reply: { found: false, handover: { rule: 'misses' } } })
    expect(two.conversation.status).toBe('waiting-person')
    // after a handover the count starts again
    const three = await ask('help', 'okapi theremin', { conversation: one.conversation.id })
    expect((await inputOf(three.turn)).misses).toBe(0)
    expect(three.turn.reply).toMatchObject({ found: false, handover: null })
    await p.assistants.update(T, 'help', { settings: { handover: { afterMisses: 0 } } })
    // a run that nobody answers is cancelled: the handover is closed, with no turn of a person
    await p.services.runs.cancel(T, two.turn.runId!)
    const c = await p.assistants.conversation(T, one.conversation.id)
    expect(c.conversation.status).toBe('open')
    expect(c.turns.map((t) => [t.role, t.handover])).toEqual([['customer', undefined], ['assistant', undefined], ['customer', undefined], ['assistant', 'closed'], ['customer', undefined], ['assistant', undefined]])
  })

  it('is stored as the workspace records things: an address of a person is not kept, but the run works with it', async () => {
    let shown = ''
    play = (req) => ((shown = req.prompt ?? ''), answer('I have noted it. A card fee is refunded in 5 days [1].', { cites: [1] }))
    const r = keep(await ask('help', 'My address is lena@home.example. How long does the refund of a card fee take?'))
    const c = await p.assistants.conversation(T, r.conversation.id)
    expect(c.turns[0]!.text).toBe('My address is [REDACTED_EMAIL]. How long does the refund of a card fee take?')
    expect(JSON.stringify(c)).not.toContain('lena@home.example')
    expect(shown).toContain('lena@home.example')
    // the earlier turns of the next message are the stored ones: from here on the model sees the marker, not the address
    play = (req) => (rewrites(req) ? { question: 'How many days until a card fee refund arrives?' } : answer('5 days [1].', { cites: [1] }))
    const next = await ask('help', 'Which address did I give you?', { conversation: r.conversation.id })
    expect((await inputOf(next.turn)).history[0]).toEqual({ role: 'customer', text: 'My address is [REDACTED_EMAIL]. How long does the refund of a card fee take?' })
  })

  it('is kept in tables that one workspace cannot read of another', async () => {
    const guarded = await p.root.query(`select relname, relrowsecurity, relforcerowsecurity from pg_class where relname in ('assistants', 'conversations', 'conversation_turns') order by relname`)
    expect(guarded.map((t) => [t.relname, t.relrowsecurity])).toEqual([['assistants', true], ['conversation_turns', true], ['conversations', true]])
    // the queries of the service name no workspace: the rule of the table is what keeps them apart
    for (const table of ['assistants', 'conversations', 'conversation_turns']) {
      expect((await p.root.forTenant(T).query(`select count(*)::int as n from ${table}`))[0].n, table).toBeGreaterThan(0)
      expect((await p.root.forTenant('t2').query(`select count(*)::int as n from ${table}`))[0].n, table).toBe(0)
    }
    await expect(p.root.forTenant('t2').query(`insert into conversation_turns (tenant_id, id, conversation, n, role, status) values ($1, 'turn_other', 'conv_x', 1, 'customer', 'done')`, [T])).rejects.toThrow()
  })
})

describe('a handover', () => {
  it('asks a person, tells the customer so, and adds the words of the person as a turn of their own, once', async () => {
    play = () => answer('It takes 5 days [1].', { cites: [1] })
    const r = keep(await ask('help', 'I want to talk to a person about the refund of a card fee'))
    const id = r.conversation.id
    expect(r.conversation.status).toBe('waiting-person')
    expect(r.turn).toMatchObject({ status: 'done', handover: 'open', text: 'I have passed this to a person. They will answer here.', reply: { handover: { rule: 'asked', reason: 'the customer asked for a person' }, cites: [] } })
    expect((await run(r.turn.runId!)).run.status).toBe('waiting')
    const review = (await p.services.runs.openReviews(T)).find((v) => v.runId === r.turn.runId)!
    expect(review.question).toContain('the support lead')
    expect(review.question).toContain('Why: the customer asked for a person.')

    // the conversation still takes messages, each with its own run, and the handover stays open
    const next = await ask('help', 'How long does the refund of a loan fee take?', { conversation: id })
    expect(next.turn).toMatchObject({ n: 4, status: 'done', text: 'It takes 5 days [1].' })
    expect(next.turn.runId).not.toBe(r.turn.runId)
    expect(next.conversation.status).toBe('waiting-person')
    // settling a run that still waits changes nothing
    expect(await p.assistants.settle(T, r.turn.runId!)).toMatchObject({ handover: 'open' })
    expect((await p.assistants.conversation(T, id)).turns).toHaveLength(4)

    await p.services.runs.answerReview(T, review.id, { decision: 'approved', changes: { answer: 'This is Ana from support. I have refunded the fee today.' }, comment: 'refunded by hand', by: 'ana' })
    // the run has not gone on yet: nothing to add
    expect((await p.assistants.conversation(T, id)).turns).toHaveLength(4)
    await p.worker.drain()
    expect((await run(r.turn.runId!)).run.status).toBe('finished')
    // read twice, and settled by hand twice more, at the same moment: the person's turn is there once
    const [c] = await Promise.all([p.assistants.conversation(T, id), p.assistants.conversation(T, id), p.assistants.settle(T, r.turn.runId!), p.assistants.settle(T, r.turn.runId!)])
    const again = await p.assistants.conversation(T, id)
    expect(again.turns).toHaveLength(5)
    expect(c.turns.length).toBeLessThanOrEqual(5)
    expect(again.turns[4]).toMatchObject({ n: 5, role: 'person', status: 'done', text: 'This is Ana from support. I have refunded the fee today.', by: 'ana', runId: r.turn.runId })
    expect(again.turns[1]).toMatchObject({ handover: 'closed', text: 'I have passed this to a person. They will answer here.' })
    expect(again.conversation).toMatchObject({ status: 'open', turns: 5 })
    // the next message has the person's words among the earlier turns
    const after = await ask('help', 'Thank you. And a loan fee?', { conversation: id })
    expect((await inputOf(after.turn)).history.at(-1)).toEqual({ role: 'person', text: 'This is Ana from support. I have refunded the fee today.' })
  })

  it('takes the comment of the person when they did not change the answer, and adds no turn when they said nothing', async () => {
    play = () => answer('It takes 5 days [1].')
    const one = keep(await ask('help', 'I have a complaint about the refund of a card fee'))
    expect(one.turn.reply!.handover).toMatchObject({ rule: 'topic' })
    const two = await ask('help', 'Please let me speak to a human about my card fee', { conversation: one.conversation.id })
    expect(two.conversation.status).toBe('waiting-person')
    const open = (await p.services.runs.openReviews(T)).filter((v) => [one.turn.runId, two.turn.runId].includes(v.runId))
    expect(open).toHaveLength(2)
    await p.services.runs.answerReview(T, open.find((v) => v.runId === one.turn.runId)!.id, { decision: 'rejected', comment: 'We cannot take complaints in this chat. Please write to us.', by: 'ana' })
    await p.worker.drain()
    const c = await p.assistants.conversation(T, one.conversation.id)
    expect(c.turns.at(-1)).toMatchObject({ role: 'person', text: 'We cannot take complaints in this chat. Please write to us.' })
    // the other handover is still open
    expect(c.conversation.status).toBe('waiting-person')
    await p.services.runs.answerReview(T, open.find((v) => v.runId === two.turn.runId)!.id, { decision: 'approved', by: 'ana' })
    await p.worker.drain()
    const d = await p.assistants.conversation(T, one.conversation.id)
    expect(d.turns).toHaveLength(c.turns.length)
    expect(d.conversation.status).toBe('open')
    expect(d.turns.filter((t) => t.handover).map((t) => t.handover)).toEqual(['closed', 'closed'])
  })

  it('gives the person the question, what the customer was told and the titles of the documents, and nothing of how the answer was made', async () => {
    play = () => answer('It takes 5 days [1].', { cites: [1] })
    const r = keep(await ask('help', 'I want to talk to a person about the refund of a card fee'))
    const reply = r.turn.reply!
    // the turn itself keeps everything, behind its own views
    expect(reply.sources.length).toBeGreaterThan(0)
    expect(reply.sources[0]!.text).toContain('refund of a card fee')
    expect(reply.steps.length).toBeGreaterThan(0)
    const told = 'I have passed this to a person. They will answer here.'
    expect(reply.forPerson).toEqual({ question: 'I want to talk to a person about the refund of a card fee', answer: told, sources: [...new Set(reply.sources.map((s) => s.title))] })
    // the review, as the queue gives it to everybody who may read reviews
    const review = (await p.services.runs.openReviews(T)).find((v) => v.runId === r.turn.runId)!
    expect(review.data).toEqual(reply.forPerson)
    const data = JSON.stringify(review.data)
    for (const kept of [reply.sources[0]!.text, 'zq-doc-card', '"steps"', '"settings"', '"handover"', '"match"', 'script']) expect(data, kept).not.toContain(kept)
    // the person still writes the words for the customer into the field "answer"
    await p.services.runs.answerReview(T, review.id, { decision: 'approved', changes: { answer: 'This is Ana. The fee is back on your card.' }, by: 'ana' })
    await p.worker.drain()
    const c = await p.assistants.conversation(T, r.conversation.id)
    expect(c.turns.at(-1)).toMatchObject({ role: 'person', text: 'This is Ana. The fee is back on your card.' })
    // and the box of the person ends with the data of the review, not with the whole reply
    const person = ((await run(r.turn.runId!)).run.output as { nodes: { person: { data: Record<string, unknown> } } }).nodes.person
    expect(Object.keys(person.data).sort()).toEqual(['answer', 'question', 'sources'])
    expect(person).toMatchObject({ decision: 'approved', data: { question: reply.forPerson!.question, answer: 'This is Ana. The fee is back on your card.', sources: reply.forPerson!.sources } })
  })

  it('asks nobody when the turn stays with the assistant, and that data is in no view of the turn', async () => {
    play = () => answer('It takes 5 days [1].', { cites: [1] })
    const r = keep(await ask('help', 'How long does the refund of a card fee take?'))
    expect(r.turn.reply!.handover).toBeNull()
    expect((await p.services.runs.openReviews(T)).filter((v) => v.runId === r.turn.runId)).toEqual([])
    // the box writes the field in every reply. It is data for a review, and a view of a turn never shows it
    expect(r.turn.reply!.forPerson).toEqual({ question: 'How long does the refund of a card fee take?', answer: 'It takes 5 days [1].', sources: [...new Set(r.turn.reply!.sources.map((s) => s.title))] })
    const settings = (await p.assistants.get(T, 'help')).settings
    for (const audience of ['customer', 'admin'] as const) expect(JSON.stringify(viewFor(settings, audience, r.turn)), audience).not.toContain('forPerson')
  })
})

describe('waiting for the run', () => {
  it('with no worker in the process, waits while somebody else does the work', async () => {
    play = () => answer('A card fee is refunded in 5 days [1].', { cites: [1] })
    const asking = waiting(20_000).ask(T, 'help', { message: 'How long does the refund of a card fee take?', by: BY })
    // the worker of the test stands for the worker process
    let worked = 0
    for (let i = 0; i < 500 && !worked; i++) {
      await sleep(10)
      worked = await p.worker.drain()
    }
    const r = keep(await asking)
    expect(worked).toBeGreaterThan(0)
    expect(r.turn).toMatchObject({ status: 'done', text: 'A card fee is refunded in 5 days [1].' })
  })

  it('gives the turn back as pending when the time is up, refuses the next message with a plain sentence, and finishes the turn when the conversation is read', async () => {
    play = () => answer('A card fee is refunded in 5 days [1].', { cites: [1] })
    const r = keep(await waiting(30).ask(T, 'help', { message: 'How long does the refund of a card fee take?', by: BY }))
    expect(r.turn).toMatchObject({ n: 2, role: 'assistant', status: 'pending', text: '' })
    expect(r.turn.runId).toBeTruthy()
    expect(r.turn.reply).toBeUndefined()
    const id = r.conversation.id
    // also the service that could work it off refuses: one message of a conversation at a time
    const refused = await ask('help', 'And a loan?', { conversation: id }).catch((e) => e)
    expect(refused).toMatchObject({ kind: 'conflict', message: expect.stringMatching(/still answering the last message/) })
    expect((await p.assistants.conversation(T, id)).turns.map((t) => t.status)).toEqual(['done', 'pending'])
    expect(await p.assistants.settle(T, r.turn.runId!)).toMatchObject({ status: 'pending' })
    await p.worker.drain()
    const c = await p.assistants.conversation(T, id)
    expect(c.turns.map((t) => [t.status, t.text])).toEqual([['done', 'How long does the refund of a card fee take?'], ['done', 'A card fee is refunded in 5 days [1].']])
    // settled a second time, nothing changes
    expect(await p.assistants.settle(T, r.turn.runId!)).toEqual(c.turns[1])
    play = (req) => (rewrites(req) ? { question: 'How long does the refund of a loan fee take?' } : answer('9 days [1].', { cites: [1] }))
    expect((await ask('help', 'And a loan?', { conversation: id })).turn).toMatchObject({ n: 4, status: 'done' })
  })

  it('takes one of two messages that come at the same moment, and refuses the other', async () => {
    play = () => answer('A card fee is refunded in 5 days [1].', { cites: [1] })
    const first = keep(await ask('help', 'How long does the refund of a card fee take?'))
    const id = first.conversation.id
    const both = await Promise.allSettled([ask('help', 'And once more?', { conversation: id }), ask('help', 'And twice more?', { conversation: id })])
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ kind: 'conflict' })
    const c = await p.assistants.conversation(T, id)
    expect(c.turns.map((t) => [t.n, t.role, t.status])).toEqual([[1, 'customer', 'done'], [2, 'assistant', 'done'], [3, 'customer', 'done'], [4, 'assistant', 'done']])
    // one run for each turn of the assistant, and no more
    const runs = await p.root.forTenant(T).query(`select id from runs where input->>'conversation' = $1`, [id])
    expect(runs.map((r) => r.id).sort()).toEqual(c.turns.flatMap((t) => (t.runId ? [t.runId] : [])).sort())
  })

  it('makes a turn failed when its run fails or is cancelled, and the conversation goes on', async () => {
    play = () => { throw new Error('the model is away') }
    const r = keep(await ask('help', 'How long does the refund of a card fee take?'))
    expect(r.turn).toMatchObject({ status: 'failed', text: '', error: expect.stringContaining('the model is away') })
    expect(r.turn.reply).toBeUndefined()
    play = () => answer('5 days [1].', { cites: [1] })
    const stuck = await waiting(0).ask(T, 'help', { message: 'And again?', by: BY, conversation: r.conversation.id })
    expect(stuck.turn.status).toBe('pending')
    await p.services.runs.cancel(T, stuck.turn.runId!)
    const c = await p.assistants.conversation(T, r.conversation.id)
    expect(c.turns.map((t) => [t.role, t.status])).toEqual([['customer', 'done'], ['assistant', 'failed'], ['customer', 'done'], ['assistant', 'failed']])
    expect(c.turns[3]!.error).toBe('the run was cancelled')
    // a turn that failed is not among the earlier turns of the next one
    const next = await ask('help', 'How long does the refund of a card fee take?', { conversation: r.conversation.id })
    expect(next.turn).toMatchObject({ n: 6, status: 'done' })
    expect((await inputOf(next.turn)).history).toEqual([{ role: 'customer', text: 'How long does the refund of a card fee take?' }, { role: 'customer', text: 'And again?' }])
  })

  it('never starts a second run for one turn, and gives up a turn whose run was never started', async () => {
    const r = keep(await ask('help', 'How long does the refund of a card fee take?'))
    const id = r.conversation.id
    const db = p.root.forTenant(T)
    // the request id of a run is the id of its turn: the same call again gives the same run
    const input = await inputOf(r.turn)
    expect(await p.services.ingress.api(T, 'assistant-help', input, { requestId: r.turn.id, kind: 'chat' })).toEqual({ runId: r.turn.runId, deduped: true })
    // the program stopped after the run was started and before the turn knew its run
    await db.query(`update conversation_turns set run_id = null, status = 'pending', text = '', reply = null where id = $1`, [r.turn.id])
    const c = await p.assistants.conversation(T, id)
    expect(c.turns[1]).toMatchObject({ status: 'done', runId: r.turn.runId, text: r.turn.text })
    // the program stopped before the run was started: young, the turn waits; old, it is given up
    await db.query(`insert into conversation_turns (tenant_id, id, conversation, n, role, status) values ($1, 'turn_lost', $2, 3, 'assistant', 'pending')`, [T, id])
    expect((await p.assistants.conversation(T, id)).turns[2]).toMatchObject({ status: 'pending' })
    await expect(ask('help', 'Hello?', { conversation: id })).rejects.toMatchObject({ kind: 'conflict' })
    await db.query(`update conversation_turns set created_at = now() - interval '5 minutes' where id = 'turn_lost'`)
    expect((await p.assistants.conversation(T, id)).turns[2]).toMatchObject({ status: 'failed', error: 'the run of this turn was never started' })
    expect((await ask('help', 'How long does the refund of a card fee take?', { conversation: id })).turn).toMatchObject({ n: 5, status: 'done' })
  })

  it('leaves the conversation as it was when the run cannot be started', async () => {
    const down = new AssistantService({ ...p.assistants.deps, starter: { api: async () => { throw new Error('the queue is away') } } })
    const before = (await p.assistants.conversations(T, 'help')).length
    await expect(down.ask(T, 'help', { message: 'Hello', by: BY })).rejects.toThrow('the queue is away')
    expect(await p.assistants.conversations(T, 'help')).toHaveLength(before)
    const [some] = await p.assistants.conversations(T, 'help')
    await expect(down.ask(T, 'help', { message: 'Hello', by: BY, conversation: some!.id })).rejects.toThrow('the queue is away')
    expect((await p.assistants.conversation(T, some!.id)).conversation.turns).toBe(some!.turns)
    await expect(p.assistants.ask(T, 'help', { message: '   ', by: BY })).rejects.toThrow(/Write a message/)
    await expect(p.assistants.ask(T, 'nobody', { message: 'Hello', by: BY })).rejects.toThrow(/no assistant "nobody"/)
    await expect(p.assistants.settle(T, 'run_that_is_not_there')).rejects.toThrow(/no turn of a conversation/)
  })
})

describe('the customer of a conversation', () => {
  it('may be a key with no customer of that name in the workspace: the run carries the key, and the conversation works', async () => {
    expect((await p.services.customers.list(T)).customers).toEqual([])
    await p.assistants.update(T, 'help', { settings: { customerKnowledge: true } })
    play = () => answer('A card fee is refunded in 5 days [1].', { cites: [1] })
    const r = keep(await ask('help', 'How long does the refund of a card fee take?', { customer: 'walk-in-77' }))
    expect(r.turn).toMatchObject({ status: 'done', text: 'A card fee is refunded in 5 days [1].' })
    expect(r.conversation.customer).toBe('walk-in-77')
    const v = await run(r.turn.runId!)
    expect(v.run).toMatchObject({ status: 'finished', customer: 'walk-in-77', customerName: null, recognised: { by: 'given' } })
    // the box asked which collections are this customer's, and went on with none
    expect(r.turn.reply!.steps[0]).toMatchObject({ kind: 'tool', name: 'list-knowledge', found: 0 })

    // the next message needs no customer again, and runs for the same one
    play = (req) => (rewrites(req) ? { question: 'How long does the refund of a loan fee take?' } : answer('9 days [1].', { cites: [1] }))
    const next = await ask('help', 'And a loan?', { conversation: r.conversation.id })
    expect((await run(next.turn.runId!)).run.customer).toBe('walk-in-77')
    // another customer's key does not open it, and neither does another assistant or another workspace
    await expect(ask('help', 'And a loan?', { conversation: r.conversation.id, customer: 'walk-in-78' })).rejects.toMatchObject({ kind: 'not_found' })
    await expect(p.assistants.conversation('t2', r.conversation.id)).rejects.toMatchObject({ kind: 'not_found' })
    expect((await p.assistants.conversations(T, 'help', { customer: 'walk-in-77' })).map((c) => c.id)).toEqual([r.conversation.id])
    // the workspace still has no customer of that name: the key is reported as one that runs use with nobody behind it
    const listed = await p.services.customers.list(T)
    expect(listed.customers).toEqual([])
    expect(listed.unlisted.map((u) => u.id)).toContain('walk-in-77')
    await p.assistants.update(T, 'help', { settings: { customerKnowledge: false } })
  })
})

describe('an assistant with a workflow of its own', () => {
  const OWN = `
workflow: front-desk
nodes:
  in: { use: triggers/chat }
  reply:
    use: agents/assistant
    config: { maxSteps: 2 }
    in: { message: $.trigger.message, history: $.trigger.history, settings: $.trigger.settings, misses: $.trigger.misses }
edges:
  - in -> reply
`
  const NO_CHAT = `
workflow: mail-desk
nodes:
  mail: { use: triggers/email, config: { mailbox: desk } }
  reply: { use: agents/assistant, in: { message: $.trigger.body } }
edges:
  - mail -> reply
`
  it('has to be live and start with the chat trigger', async () => {
    await expect(p.assistants.create(T, { title: 'Desk', workflow: 'front-desk' })).rejects.toThrow('the workflow "front-desk" is not live')
    await p.deployWorkflow(T, NO_CHAT)
    await expect(p.assistants.create(T, { title: 'Desk', workflow: 'mail-desk' })).rejects.toThrow('the workflow "mail-desk" does not start with the chat trigger (triggers/chat)')
    await p.deployWorkflow(T, OWN)
    const a = await p.assistants.create(T, { title: 'Desk', workflow: 'front-desk', settings: { knowledge: ['help'], model: 'script', show: { customer: 'none' } } })
    expect(a).toMatchObject({ name: 'desk', workflow: 'front-desk' })
    // no workflow of its own was deployed
    expect(await p.services.deployments.labels(T, 'assistant-desk')).toEqual({})
  })

  it('finds the answer by what the box is, whatever it is called there', async () => {
    play = () => answer('A card fee is refunded in 5 days [1].', { cites: [1] })
    const r = keep(await ask('desk', 'How long does the refund of a card fee take?'))
    expect(r.turn).toMatchObject({ status: 'done', text: 'A card fee is refunded in 5 days [1].' })
    expect((await run(r.turn.runId!)).run.workflow).toBe('front-desk')
    // a conversation of one assistant is not one of another
    await expect(ask('help', 'And a loan?', { conversation: r.conversation.id })).rejects.toMatchObject({ kind: 'not_found' })
  })

  it('goes back to a workflow of its own, and is removed with its conversations while the runs stay', async () => {
    const a = await p.assistants.update(T, 'desk', { workflow: null })
    expect(a.workflow).toBe('assistant-desk')
    expect((await p.services.deployments.labels(T, 'assistant-desk')).live).toBeTruthy()
    const r = await ask('desk', 'How long does the refund of a card fee take?')
    expect((await run(r.turn.runId!)).run.workflow).toBe('assistant-desk')
    expect(await p.assistants.remove(T, 'desk')).toEqual({ conversations: 2 })
    await expect(p.assistants.get(T, 'desk')).rejects.toMatchObject({ kind: 'not_found' })
    await expect(p.assistants.conversation(T, r.conversation.id)).rejects.toMatchObject({ kind: 'not_found' })
    made.delete(r.conversation.id)
    for (const id of [...made]) if (!(await p.root.forTenant(T).query('select 1 from conversations where id = $1', [id])).length) made.delete(id)
    expect((await run(r.turn.runId!)).run.status).toBe('finished')
    expect((await p.services.deployments.labels(T, 'assistant-desk')).live).toBeTruthy()
  })
})

describe('what a customer is shown of all of this', () => {
  const ALLOWED = ['id', 'n', 'role', 'text', 'at', 'status', 'handedOver', 'sources']
  const SOURCE: Record<string, string[]> = { none: [], titles: ['n', 'title', 'link'], quotes: ['n', 'title', 'link', 'heading', 'page', 'quote'] }

  it('is never a score, a step, a cost, a run, a document id or the searched question, for any setting', async () => {
    expect(made.size).toBeGreaterThan(8)
    let turns = 0
    let withSources = 0
    for (const id of made) {
      const c = await p.assistants.conversation(T, id)
      // everything the server knows that a customer must not be shown
      const runs = new Set(c.turns.flatMap((t) => (t.runId ? [t.runId] : [])))
      const hidden = new Set<string>(['zq-doc-card', 'zq-doc-loan', 'keyword', 'fuzzy', 'list-knowledge', 'search-knowledge', BY, ...runs])
      for (const t of c.turns) {
        for (const s of t.reply?.sources ?? []) for (const v of [s.id, s.document]) hidden.add(v)
        if (t.reply?.handover) hidden.add(t.reply.handover.reason)
        // the full question only where it is not what the customer typed
        if (t.reply && !c.turns.some((x) => x.role === 'customer' && x.text === t.reply!.question)) hidden.add(t.reply.question)
      }
      for (const show of ['none', 'titles', 'quotes'] as const) {
        const settings = { ...c.settings, show: { ...c.settings.show, customer: show } }
        for (const t of c.turns) {
          const view = viewFor(settings, 'customer', t) as unknown as Record<string, unknown>
          turns++
          expect(Object.keys(view).filter((k) => !ALLOWED.includes(k))).toEqual([])
          const sources = (view.sources ?? []) as Record<string, unknown>[]
          if (show === 'none' || t.role !== 'assistant') expect(view.sources).toBeUndefined()
          for (const s of sources) {
            withSources++
            expect(Object.keys(s).filter((k) => !SOURCE[show].includes(k))).toEqual([])
            // only a source the answer rests on
            expect(t.reply!.cites).toContain(s.n)
          }
          const text = JSON.stringify(view)
          // as it would stand inside JSON, so a sentence with quotes in it is found too
          for (const secret of hidden) expect(text.includes(JSON.stringify(secret).slice(1, -1)), `"${secret}" in the ${show} view of turn ${t.n} of ${id}`).toBe(false)
          expect(text).not.toMatch(/"(match|by|steps|cost|runId|run_id|document|base|question|handover|found|cites|error|reply|score)"/)
          if (show === 'none' && t.role === 'assistant') expect(view.text).not.toMatch(/\[\d+\]/)
        }
      }
    }
    // the walk saw real turns with sources, a handover, a person, a failure and a pending one
    expect(turns).toBeGreaterThan(60)
    expect(withSources).toBeGreaterThan(10)
  })
})
