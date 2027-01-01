import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { assistantPrompts, orderIntakeModel } from '@ap/components'
import { combinedFakeModel, platformFor, prepareWorkspaceForBlueprint, registryFor, runBlueprintCase, runBlueprintTests, seedBlueprint, type Platform } from '@ap/control-api'
import { compileWorkflow } from '@ap/runtime'
import type { Blueprint } from '@ap/blueprints'
import type { ModelRequest } from '@ap/ports'
import { chatAnswer, chatModel, chatStart } from '../blueprints/_kit.ts'
import sample from './e2e/chat-sample/index.ts'

/**
 * What a blueprint sets up besides its workflow, and a case that is one turn of a chat. The blueprint is the small
 * sample in tests/e2e/chat-sample: two collections of documents (one of them of one customer), an assistant, a
 * scripted model and cases. Everything runs on a real platform: the knowledge store, the assistant service, the run
 * record, the queue and the worker. Only the model is played by code.
 */
let p: Platform
const T = 'demo'
const kase = (name: string) => sample.cases.find((c) => c.name.startsWith(name))!
const run = (name: string) => runBlueprintCase(p, sample, T, kase(name))
/** The requests the stand-in model got, to look at a prompt as the assistant box really wrote it. */
const asked = (words: RegExp, key = 'assistant.answer'): ModelRequest => p.fake.calls.find((c) => c.meta?.promptKey === key && words.test(c.prompt))!

beforeAll(async () => {
  p = await platformFor(sample)
  await seedBlueprint(p, sample, T)
}, 120000)
afterAll(() => p.close())

describe('the sample, held to what tests/blueprints.test.ts asks of every blueprint of the library', () => {
  // a chat blueprint that is copied from the sample into blueprints/ goes through that file. These are its checks.
  it('compiles, has a README, at least three cases, and brings every prompt its boxes use', () => {
    const registry = registryFor(sample)
    expect(() => compileWorkflow(sample.ir, registry)).not.toThrow()
    expect(existsSync(join(sample.dir, 'README.md'))).toBe(true)
    expect(sample.cases.length).toBeGreaterThanOrEqual(3)
    for (const node of Object.values(sample.ir.nodes)) {
      const comp = registry.get(node.use)!
      const key = (node.config as { prompt?: unknown }).prompt
      for (const k of typeof key === 'string' ? [key] : comp.prompts ?? []) expect(Object.keys(sample.prompts), `prompt ${k}`).toContain(k)
    }
    // the assistant box is the one that asks for prompts here: the three of the platform, by the same names
    expect(Object.keys(sample.prompts).sort()).toEqual(Object.keys(assistantPrompts).sort())
  })

  it('tells the model in every prompt that what came in is data', () => {
    for (const [key, text] of Object.entries(sample.prompts)) expect(text, key).toMatch(/\bis data\./)
  })

  it('keeps in its own prompts the lines a scripted model reads a turn by, and every value the box fills in', () => {
    const lines = (text: string) => text.split('\n').filter((l) => /:$|^Topics that go to a person:/.test(l))
    const values = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort()
    for (const [key, text] of Object.entries(assistantPrompts)) {
      expect(lines(sample.prompts[key]!), key).toEqual(lines(text))
      expect(values(sample.prompts[key]!), key).toEqual(values(text))
    }
  })

  it('passes its own cases in a fresh engine, the way the suite of all blueprints runs them', async () => {
    const r = await runBlueprintTests(sample)
    expect(r.results.filter((x) => !x.ok).map((x) => `${x.name}: ${x.problems.join('; ')}`)).toEqual([])
    expect(r).toMatchObject({ score: 1, total: sample.cases.length })
  })
})

describe('a blueprint with documents and an assistant, set up in a workspace', () => {
  it('makes each collection with its settings over the defaults, its access, its customer and its questions', async () => {
    const help = await p.knowledge.get(T, 'shop-help')
    expect(help.settings.chunk).toEqual({ by: 'paragraphs', size: 600, overlap: 0 })
    // what the blueprint does not name keeps its default
    expect(help.settings.search).toEqual({ methods: ['keyword', 'terms'], take: 3, candidates: 30, perDocument: 2, strictness: 'normal', rerank: null })
    expect(help).toMatchObject({ customer: null, access: { workflows: ['chat-sample'], readers: 'everyone' }, api: false, documents: 2 })
    expect(await p.knowledge.get(T, 'acme-notes')).toMatchObject({ customer: 'acme', access: { workflows: null }, documents: 1 })
    expect((await p.knowledge.questions(T, 'shop-help')).map((q) => [q.question, q.documents])).toEqual([
      ['How long may I take to send a parcel back?', ['returns']],
      ['When is the shop open?', ['opening-hours']],
      ['Do you sell boats?', []],
    ])
    // the documents were cut the way the settings say: the two paragraphs of the page are one passage
    const docs = await p.knowledge.documents(T, 'shop-help')
    expect(docs.map((d) => [d.id, d.passages, d.details])).toEqual([['opening-hours', 1, {}], ['returns', 1, { url: 'https://shop.example.test/help/returns' }]])
  })

  it('leaves questions the test bench can run', async () => {
    const r = await p.knowledge.bench(T, 'shop-help', { a: {}, b: { search: { methods: ['exact'] } }, by: 'me' })
    expect(r.a).toMatchObject({ answerable: 2, unanswerable: 1, recall: 1 })
    expect(r.questions).toHaveLength(3)
  })

  it('makes the assistant through the assistant service, on the blueprint\'s own workflow, with the prompts of the box', async () => {
    const a = await p.assistants.get(T, 'shop-desk')
    expect(a).toMatchObject({ title: 'Shop desk', workflow: 'chat-sample', revision: 1 })
    expect(a.settings).toMatchObject({ knowledge: ['shop-help'], customerKnowledge: true, model: '', grounded: true, show: { customer: 'quotes', admin: 'full' }, handover: { whenAsked: true, to: 'the shop lead', afterMisses: 0 } })
    // no workflow of its own: it runs the one of the blueprint
    expect(await p.services.deployments.labels(T, 'assistant-shop-desk')).toEqual({})
    // the prompts of the box are the ones the blueprint brings, once each
    for (const key of ['assistant.answer', 'assistant.open', 'assistant.rewrite']) expect((await p.services.prompts.versions(T, key)).map((v) => [v.labels, v.text]), key).toEqual([[['live'], sample.prompts[key]]])
  })

  it('can be set up a second time: nothing is made twice, a collection stays as a person left it, and the assistant is put back where it differs', async () => {
    // a person changed these since
    await p.knowledge.configure(T, 'shop-help', { settings: { search: { take: 5 } } }, 'dana')
    await p.knowledge.drop(T, 'shop-help', 'opening-hours', 'dana')
    await p.assistants.update(T, 'shop-desk', { settings: { nothingFound: 'That is not in our help pages.' } }, 'dana')

    const again = await seedBlueprint(p, sample, T)
    expect(again.knowledge).toEqual([])
    // every setting the blueprint names is as it says, so nothing was written
    expect(again.assistants).toEqual({ made: [], updated: [], waiting: [] })
    expect((await p.knowledge.get(T, 'shop-help')).settings.search.take).toBe(5)
    expect((await p.knowledge.documents(T, 'shop-help')).map((d) => d.id)).toEqual(['returns'])
    expect(await p.knowledge.questions(T, 'shop-help')).toHaveLength(3)
    expect((await p.knowledge.list(T)).map((b) => b.name).sort()).toEqual(['acme-notes', 'shop-help'])
    expect((await p.assistants.list(T)).map((a) => [a.name, a.revision])).toEqual([['shop-desk', 2]])
    // as for every blueprint, each prompt it brings got a new version with the second setup, and no more than that
    expect(await p.root.forTenant(T).query(`select key, count(*)::int as n from prompt_versions group by key order by key`)).toEqual([{ key: 'assistant.answer', n: 2 }, { key: 'assistant.open', n: 2 }, { key: 'assistant.rewrite', n: 2 }])

    // a setting the blueprint names was changed: it is put back, and the one it does not name stays
    await p.assistants.update(T, 'shop-desk', { settings: { show: { customer: 'none' } } }, 'dana')
    expect((await seedBlueprint(p, sample, T)).assistants).toEqual({ made: [], updated: ['shop-desk'], waiting: [] })
    expect((await p.assistants.get(T, 'shop-desk')).settings).toMatchObject({ show: { customer: 'quotes', admin: 'full' }, nothingFound: 'That is not in our help pages.' })

    // back to the first state for the tests below
    await p.knowledge.configure(T, 'shop-help', { settings: { search: { take: 3 } } }, 'dana')
    await p.knowledge.add(T, 'shop-help', sample.knowledge[0]!.documents.find((d) => d.id === 'opening-hours')!, 'dana')
    await p.assistants.update(T, 'shop-desk', { settings: { nothingFound: 'I could not find this in what I am allowed to read.' } }, 'dana')
  })

  it('stops with plain words when the settings in blueprint.yaml are wrong, and makes nothing of that collection', async () => {
    const wrong = (settings: Record<string, unknown>): Blueprint => ({ ...sample, knowledge: [{ ...sample.knowledge[0]!, name: 'wrong-base', settings }] })
    await p.services.admin.ensureTenant('t-wrong')
    await expect(seedBlueprint(p, wrong({ search: { methods: ['keywords'] } }), 't-wrong')).rejects.toThrow(/blueprint chat-sample: the settings of the collection "wrong-base" are not right: search\.methods\.0/)
    await expect(seedBlueprint(p, wrong({ cut: { by: 'paragraphs' } }), 't-wrong')).rejects.toThrow(/settings of the collection "wrong-base" are not right/)
    await expect(seedBlueprint(p, wrong({ search: { methods: ['keyword', 'meaning'] } }), 't-wrong')).rejects.toThrow(/asks for search by meaning/)
    expect(await p.knowledge.list('t-wrong')).toEqual([])
    // a question about a document that is not there: the collection that was half made is taken away again
    await expect(p.knowledge.ensure('t-wrong', { name: 'half', title: 'Half', documents: [{ id: 'one', data: 'One page.' }], questions: [{ question: 'Where?', documents: ['two'] }] })).rejects.toThrow(/no document two/)
    expect(await p.knowledge.list('t-wrong')).toEqual([])
  })
})

describe('a case that is one turn of a chat', () => {
  it('passes every case of the sample: the reply, the customer view next to the admin view, and the conversation', async () => {
    for (const c of sample.cases) {
      const r = await runBlueprintCase(p, sample, T, c)
      expect(r.problems, c.name).toEqual([])
      expect(r.ok, c.name).toBe(true)
      expect(r.chat, c.name).toBeDefined()
    }
  })

  it('is a real run of the assistant, answered by the scripted model of the blueprint', async () => {
    const r = await run('a question the help pages answer')
    const v = (await p.services.runs.get(T, r.runId))!
    expect(v.run).toMatchObject({ workflow: 'chat-sample', status: 'finished', trigger: 'chat' })
    expect(v.run.input).toMatchObject({ assistant: 'shop-desk', message: 'How long may I take to send a parcel back?', history: [] })
    // the model was asked under the prompt key of the box, with the source the search found
    const req = asked(/send a parcel back/)
    expect(req.model).toBe('fake-fast')
    expect(req.prompt).toMatch(/\nSources:\n\[1\] Returns[^\n]*\n[^[]*A parcel can be sent back within 30 days/)
    expect(req.prompt).toContain('on the collections: shop-help')
    // both views of the same turn come back with the case
    expect(r.chat!.customer).toEqual({
      id: r.chat!.admin.id, n: 2, role: 'assistant', text: 'You can send it back within 30 days [1].', at: r.chat!.admin.at, status: 'done', handedOver: false,
      sources: [{ n: 1, title: 'Returns', heading: 'Returns', link: 'https://shop.example.test/help/returns', page: 1, quote: expect.stringContaining('within 30 days') }],
    })
    expect(r.chat!.admin).toMatchObject({ runId: r.runId, found: true, cites: [1] })
    expect(r.chat!.admin.sources![0]).toMatchObject({ base: 'shop-help', document: 'returns', match: expect.any(Number), by: expect.any(Array), link: 'https://shop.example.test/help/returns' })
    expect(r.chat!.conversation).toMatchObject({ assistant: 'shop-desk', status: 'open', turns: 2 })
    expect(r.chat!.conversation.said.map((t) => t.role)).toEqual(['customer', 'assistant'])
  })

  it('reads the notes of a customer only in the conversation of that customer', async () => {
    const acme = await run('the notes of one customer')
    expect(acme.chat!.admin.sources!.map((s) => s.base)).toEqual(['shop-help', 'acme-notes'])
    const birch = await run('another customer gets the general page')
    expect(birch.chat!.admin.sources!.map((s) => s.base)).toEqual(['shop-help'])
    expect(JSON.stringify(birch.chat)).not.toMatch(/acme|60 days/i)
    const nobody = await run('a question the help pages answer')
    expect(JSON.stringify(nobody.chat)).not.toMatch(/acme|60 days/i)
  })

  it('says what is wrong when a view is not what the case expects, and when the run is no chat turn', async () => {
    const c = kase('a question the help pages answer')
    const r = await runBlueprintCase(p, sample, T, { ...c, expect: { ...c.expect, customer_view: { text: 'Something else.', 'sources.0.link': null }, admin_view: { found: false }, conversation: { status: 'closed' } } })
    expect(r.ok).toBe(false)
    expect(r.problems).toEqual([
      'the customer view: text is "You can send it back within 30 days [1].", expected "Something else."',
      'the customer view: sources.0.link is "https://shop.example.test/help/returns", expected nothing there',
      'the admin view: found is true, expected false',
      'the conversation: status is "open", expected "closed"',
    ])
    // started as a plain run of the workflow, not through the assistant: there is no conversation to look at
    const plain: Blueprint = { ...sample, start: undefined }
    const input = { assistant: 'shop-desk', message: 'How long may I take to send a parcel back?', settings: (await p.assistants.get(T, 'shop-desk')).settings }
    const bare = await runBlueprintCase(p, plain, T, { name: 'no chat', input, answers: [], expect: { status: 'finished', outputs: {}, customer_view: { text: 'x' } } })
    // a plain run may not bring the settings of an assistant, so it fails too, and both things are said
    expect(bare.problems).toEqual([expect.stringMatching(/settings of an assistant are not taken from the input of a run/), expect.stringMatching(/its run is not a turn of a conversation/)])
    await expect(runBlueprintCase(p, sample, T, { ...c, input: { customer: 'acme' } })).rejects.toThrow(/needs a "message"/)
  })

  it('gives a turn that nobody scripted the practice answer, which says what it is', async () => {
    const r = await run('a turn that nobody scripted')
    expect(r.ok).toBe(true)
    expect(r.chat!.customer.text).toMatch(/^Practice answer, not from a real model\. The first source, "Returns[^"]*", says: .*paid back within 5 working days.* \[1\]$/)
    expect(r.chat!.customer.sources!.map((s) => s.title)).toEqual(['Returns'])
    // and with no source at all, that nothing was found
    await p.knowledge.create(T, { title: 'Empty shelf' }, 'me')
    await p.assistants.create(T, { title: 'Shelf', settings: { knowledge: ['empty-shelf'] } }, 'me')
    const none = await p.assistants.ask(T, 'shelf', { message: 'Is anything here?', by: 'me' })
    expect(none.turn).toMatchObject({ status: 'done', text: 'I could not find this in what I am allowed to read.', reply: { found: false, cites: [], sources: [] } })
    expect(none.turn.reply!.steps.find((s) => s.kind === 'model')!.detail).toMatch(/^Practice answer, not from a real model\. Nothing that covers this question was found\.$/)
  })
})

describe('an assistant of a blueprint on a workflow of its own', () => {
  it('is deployed as assistant-<name>, and the scripted model of the blueprint answers its turns too', async () => {
    // the same sample, said the other way: `workflow: assistant-side-desk` in blueprint.yaml, and with no prompts of its own
    const own: Blueprint = {
      ...sample,
      prompts: {},
      knowledge: sample.knowledge.map((k) => (k.name === 'shop-help' ? { ...k, access: { workflows: ['assistant-side-desk'] } } : k)),
      assistants: [{ ...sample.assistants[0]!, name: 'side-desk', workflow: 'assistant-side-desk' }],
      start: chatStart('side-desk'),
    }
    const seeded = await seedBlueprint(p, own, 't-own')
    expect(seeded.assistants).toEqual({ made: ['side-desk'], updated: [], waiting: [] })
    expect((await p.services.deployments.labels('t-own', 'assistant-side-desk')).live).toBeDefined()
    // a blueprint that brings no prompts for the box gets the ones of the platform
    for (const [key, text] of Object.entries(assistantPrompts)) expect((await p.services.prompts.versions('t-own', key)).map((v) => v.text), key).toEqual([text])
    const r = await runBlueprintCase(p, own, 't-own', kase('a question the help pages answer'))
    expect(r.problems).toEqual([])
    expect((await p.services.runs.get('t-own', r.runId))!.run.workflow).toBe('assistant-side-desk')
    const person = await runBlueprintCase(p, own, 't-own', kase('a customer asks for a person'))
    expect(person.problems).toEqual([])
    // a collection that does not let the workflow in stops the setup, in the words of the assistant service
    const shut: Blueprint = { ...own, assistants: [{ ...own.assistants[0]!, name: 'back-desk', workflow: 'assistant-back-desk' }] }
    await expect(seedBlueprint(p, shut, 't-own')).rejects.toThrow(/"assistant-back-desk" is not one of them/)
  })
})

describe('a workspace that is prepared for a blueprint, as the console does it', () => {
  it('gets the collections at once, and the assistant with the first call after the workflow is live', async () => {
    const W = 't-prep'
    await p.services.admin.ensureTenant(W)
    const first = await prepareWorkspaceForBlueprint(p, sample, W)
    expect((await p.knowledge.get(W, 'shop-help')).settings.chunk.by).toBe('paragraphs')
    expect(await p.knowledge.questions(W, 'shop-help')).toHaveLength(3)
    expect((await p.services.prompts.versions(W, 'assistant.answer')).map((v) => v.text)).toEqual([sample.prompts['assistant.answer']])
    // the workflow is not live here yet, so the assistant that names it cannot be made, and the call says so
    expect(first.assistants).toEqual({ made: [], updated: [], waiting: [{ name: 'shop-desk', why: 'the workflow "chat-sample" is not live in this workspace yet' }] })
    expect(await p.assistants.list(W)).toEqual([])
    await p.deployWorkflow(W, sample.workflowYaml)
    expect((await prepareWorkspaceForBlueprint(p, sample, W)).assistants).toEqual({ made: ['shop-desk'], updated: [], waiting: [] })
    expect((await p.assistants.list(W)).map((a) => [a.name, a.workflow, a.revision])).toEqual([['shop-desk', 'chat-sample', 1]])
    // what a person changed is left alone by the next call
    await p.assistants.update(W, 'shop-desk', { settings: { show: { customer: 'none' } } }, 'dana')
    expect((await prepareWorkspaceForBlueprint(p, sample, W)).assistants).toEqual({ made: [], updated: [], waiting: [] })
    expect((await p.assistants.get(W, 'shop-desk'))).toMatchObject({ revision: 2, settings: { show: { customer: 'none' } } })
    expect(await p.knowledge.questions(W, 'shop-help')).toHaveLength(3)
  })

  it('makes an assistant on a workflow of its own at once, with no workflow of the blueprint live', async () => {
    const W = 't-prep-own'
    await p.services.admin.ensureTenant(W)
    const own: Blueprint = {
      ...sample,
      knowledge: sample.knowledge.map((k) => (k.name === 'shop-help' ? { ...k, access: { workflows: ['assistant-shop-desk'] } } : k)),
      assistants: [{ ...sample.assistants[0]!, workflow: 'assistant-shop-desk' }],
    }
    expect((await prepareWorkspaceForBlueprint(p, own, W)).assistants).toEqual({ made: ['shop-desk'], updated: [], waiting: [] })
    expect(await p.services.deployments.labels(W, 'chat-sample')).toEqual({})
    const r = await p.assistants.ask(W, 'shop-desk', { message: 'How long may I take to send a parcel back?', by: 'me' })
    expect(r.turn).toMatchObject({ status: 'done', text: 'You can send it back within 30 days [1].' })
  })

  it('does not stop when the assistant service refuses an assistant: it says which one and why', async () => {
    const W = 't-prep-shut'
    await p.services.admin.ensureTenant(W)
    // the collection lets only the workflow of the blueprint in, and this assistant runs on one of its own
    const shut: Blueprint = { ...sample, assistants: [{ ...sample.assistants[0]!, workflow: 'assistant-shop-desk' }] }
    const r = await prepareWorkspaceForBlueprint(p, shut, W)
    expect(r.assistants).toEqual({ made: [], updated: [], waiting: [{ name: 'shop-desk', why: expect.stringMatching(/"assistant-shop-desk" is not one of them/) }] })
    expect(await p.assistants.list(W)).toEqual([])
    expect((await p.knowledge.list(W)).map((b) => b.name).sort()).toEqual(['acme-notes', 'shop-help'])
  })
})

describe('one stand-in model for a server that hosts every blueprint', () => {
  it('asks each blueprint\'s model, and keeps the practice answer for the turn that none of them plays', async () => {
    const returns = asked(/The message of the customer:\nHow long may I take to send a parcel back\?/)
    const unknown = asked(/The message of the customer:\nHow fast is the money paid back\?/)
    // another blueprint with a chat: it plays only the turns that search its own collection
    const other = chatModel((turn) => (turn.collections.includes('other-help') ? chatAnswer('From the other blueprint.') : undefined))
    // the order-intake model gives practice answers for an assistant, and comes first in the list as it does on a server
    const all = combinedFakeModel([orderIntakeModel, other, sample.fakeModel])
    expect(orderIntakeModel(returns)).toMatchObject({ practice: true })
    expect(await all(returns)).toMatchObject({ action: 'answer', answer: 'You can send it back within 30 days [1].' })
    expect(await all(unknown)).toMatchObject({ action: 'answer', practice: true, cites: [1], answer: expect.stringMatching(/^Practice answer, not from a real model\./) })
    // with no order-intake model in the list the practice answer is still there
    expect(await combinedFakeModel([other, sample.fakeModel])(unknown)).toMatchObject({ practice: true, found: true })
    // a workflow's own copy of a prompt is played as the prompt it was copied from
    expect(await all({ ...returns, meta: { ...returns.meta, promptKey: 'my-flow.assistant.answer' } })).toMatchObject({ answer: 'You can send it back within 30 days [1].' })
    // a follow-up that nobody plays stays as it was typed
    const follow = asked(/And on Saturday\?/, 'assistant.rewrite')
    expect(await all(follow)).toEqual({ question: 'When is the shop open on Saturday?' })
    expect(await all({ ...follow, prompt: follow.prompt.replace('And on Saturday?', 'And the other one?') })).toEqual({ question: 'And the other one?', practice: true })
    // a prompt that is not of the assistant box is not touched by any of this
    expect(await all({ model: 'fake-fast', prompt: 'Say hello.', meta: { promptKey: 'greet.main' } })).toBe('This is a practice answer. Choose a real model on this step for a real one.')
  })
})
