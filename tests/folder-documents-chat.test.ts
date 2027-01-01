import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyPatch, catalogOf, emptySpec, generateClientFiles, writeClientFiles, type ProcessSpec } from '@ap/builder'
import { createRegistry } from '@ap/components'
import { applyDocumentsChat, createPlatform, type Platform } from '@ap/control-api'
import { parseClientTables } from '@ap/core'
import type { AssistantTurnInput, ModelProvider, ModelRequest } from '@ap/ports'
import { setUpDocumentsChat, workspaceFacts } from '../apps/console/src/documents-chat.ts'

/**
 * A system Ask AI built with documents and a chat, set up in a workspace. The spec is what the interview would hold,
 * the files are the ones Generate writes, and they are set up by the function the console calls when the folder is
 * deployed. The platform is real (knowledge store, assistant service, deployments, queue and worker). Only the model
 * is a stand-in that answers what the test tells it to.
 */
const T = 'office'
const here = dirname(fileURLToPath(import.meta.url))
const catalog = catalogOf(createRegistry())
let p: Platform
let scratch: string
let play: (req: ModelRequest) => unknown = () => ({})
const seen: ModelRequest[] = []
const script: ModelProvider = {
  name: 'script', supports: (m) => m === 'script',
  generate: async (r) => {
    seen.push(r)
    const json = play(r)
    return { text: JSON.stringify(json), json, model: r.model, provider: 'script', tokensIn: 100, tokensOut: 10, costUsd: 0.001 }
  },
}

const CHAT = applyPatch(emptySpec(), {
  name: 'help-chat', title: 'Help chat', summary: 'Answers customers from the help articles.',
  trigger: { kind: 'chat', description: 'A customer writes in the chat' },
  steps: [
    { id: 'answer', label: 'Answer', kind: 'agent', use: 'agents/assistant', purpose: 'Answers from the help articles.' },
    { id: 'handover', label: 'Does a person take over?', kind: 'decision', use: 'decisions/rules', config: { rules: ['data.handover exists'] }, inputs: { data: '$.nodes.answer' } },
    { id: 'person', label: 'A person answers', kind: 'review', use: 'reviews/person', inputs: { data: '$.nodes.answer.forPerson', why: '$.nodes.answer.handover.reason' } },
  ],
  edges: ['answer -> handover', 'handover.yes -> person'],
  needs: { documents: true, assistant: true, api: false, why: 'Customers ask in their own words, and the answers are in the help articles.' },
  knowledge: [
    { name: 'help-articles', title: 'Help articles', holds: 'The articles of the help centre.', why: 'Every answer comes from them.', audience: 'customers', chunk: { by: 'paragraphs', size: 600 }, search: { methods: ['keyword', 'terms'], take: 3 }, settingsWhy: 'Short paragraphs, asked for by the words they use.' },
    { name: 'faq', title: 'Questions and answers', why: 'Short answers to what is asked most.', audience: 'customers', search: { methods: ['keyword', 'meaning'] }, settingsWhy: 'People ask in other words than the answers use, so they are searched by meaning once an embedding model is chosen.' },
    { name: 'customer-notes', title: 'Notes per customer', why: 'What each customer agreed with us.', perCustomer: true },
  ],
  assistants: [{
    name: 'help-desk', title: 'Help desk', why: 'Customers ask it how the product works.', instructions: 'Answer briefly and kindly, from the help articles only.',
    knowledge: ['help-articles', 'faq', 'customer-notes'], show: { customer: 'quotes', admin: 'full' }, showWhy: 'The articles are written for customers.',
  }],
})

const INTAKE = applyPatch(emptySpec(), {
  name: 'order-intake', title: 'Order intake', summary: 'Reads orders from email.',
  trigger: { kind: 'email', description: 'An order arrives by email' },
  steps: [{ id: 'read_order', label: 'Read the order', kind: 'code', purpose: 'Reads the order lines.' }],
  needs: { documents: true, assistant: true, api: false, why: 'Staff ask about open orders and about the handbook in their own words.' },
  knowledge: [{ name: 'handbook', title: 'Handbook', why: 'How orders are handled.', audience: 'staff' }],
  assistants: [
    { name: 'order-desk', title: 'Order desk', why: 'Staff ask it about open orders.', tables: ['orders'], show: { customer: 'none', admin: 'full' }, showWhy: 'Only staff use it.' },
    { name: 'staff-help', title: 'Staff help', why: 'Staff ask it how orders are handled.', knowledge: ['handbook'], show: { customer: 'none', admin: 'full' }, showWhy: 'The handbook is written for staff.' },
  ],
})

const NEITHER = applyPatch(emptySpec(), {
  name: 'invoice-matching', title: 'Invoice matching', summary: 'Matches invoices to purchase orders.',
  trigger: { kind: 'email', description: 'An invoice arrives by email' },
  steps: [{ id: 'match_po', label: 'Match the purchase order', kind: 'code', purpose: 'Finds the purchase order.' }],
  needs: { documents: false, assistant: false, api: false, why: 'An invoice comes in and ends in a posting.' },
})

/** Writes the folder Generate makes for a spec, and gives its place. */
const folderOf = (spec: ProcessSpec) => {
  writeClientFiles(scratch, spec.name!, generateClientFiles(spec, catalog).files)
  return join(scratch, spec.name!)
}
const setUp = (spec: ProcessSpec) => setUpDocumentsChat(p, T, spec.name!, join(scratch, spec.name!))
const names = async () => ({ collections: (await p.knowledge.list(T)).map((k) => k.name).sort(), assistants: (await p.assistants.list(T)).map((a) => a.name).sort() })

beforeAll(async () => {
  mkdirSync(join(here, '..', '.data'), { recursive: true })
  scratch = mkdtempSync(join(here, '..', '.data', 'fdc-'))
  p = await createPlatform({ extraProviders: [script], worker: { retryInMs: 0 } })
  await p.services.admin.ensureTenant(T, 'Office')
  for (const spec of [CHAT, INTAKE, NEITHER]) folderOf(spec)
}, 120000)
afterAll(async () => {
  await p.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('a folder that needs neither', () => {
  it('has neither file, and setting it up touches nothing', async () => {
    expect(await setUp(NEITHER)).toBeUndefined()
    expect(await names()).toEqual({ collections: [], assistants: [] })
    expect(await p.services.prompts.versions(T, 'assistant.answer')).toEqual([])
  })

  it('tells Ask AI what the workspace has', async () => {
    const facts = await workspaceFacts(p, T)
    expect(facts.tables).toEqual([])
    expect(typeof facts.embedding).toBe('boolean')
  })
})

describe('a chat system with documents, set up when its folder is deployed', () => {
  it('makes each collection empty, with its settings, and says what a person still has to do', async () => {
    const r = (await setUp(CHAT))!
    expect(r.collections).toEqual({ made: ['help-articles', 'faq'], there: [], notMade: [{ name: 'customer-notes', why: 'each customer has one of their own' }] })
    const help = await p.knowledge.get(T, 'help-articles')
    expect(help).toMatchObject({ title: 'Help articles', documents: 0, api: false, customer: null })
    // what the spec names lies over the defaults of the store
    expect(help.settings.chunk).toEqual({ by: 'paragraphs', size: 600, overlap: 150 })
    expect(help.settings.search).toMatchObject({ methods: ['keyword', 'terms'], take: 3 })
    // search by meaning is not turned on by the setup: the model it needs is a person's choice
    const faq = await p.knowledge.get(T, 'faq')
    expect(faq.settings.search.methods).toEqual(['keyword'])
    expect(faq.settings.embedding).toBeNull()
    expect(r.notes).toContain('The collection "help-articles" is made and empty. Add its documents under Knowledge.')
    expect(r.notes.find((n) => n.includes('"faq" is meant to be searched by meaning'))).toMatch(/choose the model and add "meaning"/)
    expect(r.notes.find((n) => n.includes('"customer-notes" is one per customer'))).toMatch(/Make it for a customer under Knowledge/)
  })

  it('does not make the assistant while its workflow is not live, and says so', async () => {
    const r = (await setUp(CHAT))!
    expect(r.assistants).toEqual({ made: [], there: [], waiting: [{ name: 'help-desk', why: 'the workflow "help-chat" is not live in this workspace yet' }] })
    expect(r.notes).toContain('The assistant "help-desk" is not made yet: the workflow "help-chat" is not live in this workspace yet. It is made the next time this folder is set up after that.')
    expect((await names()).assistants).toEqual([])
    // the prompts of the assistant box are there before the workflow is deployed
    expect((await p.services.prompts.versions(T, 'assistant.answer')).map((v) => v.labels)).toEqual([['live']])
  })

  it('makes nothing twice: the second setup finds the collections there', async () => {
    const before = await names()
    const r = (await setUp(CHAT))!
    expect(r.collections).toMatchObject({ made: [], there: ['help-articles', 'faq'] })
    expect(r.notes.filter((n) => n.includes('is made and empty'))).toEqual([])
    expect(await names()).toEqual(before)
    expect(await p.services.prompts.versions(T, 'assistant.answer')).toHaveLength(1)
  })

  it('leaves a collection a person changed as it is', async () => {
    await p.knowledge.configure(T, 'help-articles', { settings: { search: { take: 5 } } }, 'dana')
    await setUp(CHAT)
    expect((await p.knowledge.get(T, 'help-articles')).settings.search.take).toBe(5)
  })

  it('still waits while the workflow is only a draft, and makes the assistant once it is live', async () => {
    const yaml = readFileSync(join(scratch, 'help-chat', 'workflow.yaml'), 'utf8')
    await p.deployWorkflow(T, yaml, { label: 'draft' })
    expect((await setUp(CHAT))!.assistants).toMatchObject({ made: [], waiting: [{ name: 'help-desk' }] })
    await p.deployWorkflow(T, yaml, { label: 'live' })
    const r = (await setUp(CHAT))!
    expect(r.assistants).toEqual({ made: ['help-desk'], there: [], waiting: [] })
    const a = await p.assistants.get(T, 'help-desk')
    // the collection of each customer is read through customerKnowledge, never by name
    expect(a).toMatchObject({ title: 'Help desk', workflow: 'help-chat', settings: { instructions: 'Answer briefly and kindly, from the help articles only.', knowledge: ['help-articles', 'faq'], customerKnowledge: true, show: { customer: 'quotes', admin: 'full' }, api: false } })
    expect((await setUp(CHAT))!.assistants).toEqual({ made: [], there: ['help-desk'], waiting: [] })
    expect((await names()).assistants).toEqual(['help-desk'])
  })

  it('answers a message from the documents a person added: the settings of the assistant reach the assistant box', async () => {
    await p.knowledge.add(T, 'help-articles', { id: 'returns', title: 'Returns', data: 'A parcel can be sent back within 30 days.' }, 'dana')
    await p.assistants.update(T, 'help-desk', { settings: { model: 'script', followUps: 'as-is' } }, 'dana')
    play = () => ({ action: 'answer', answer: 'You can send it back within 30 days [1].', cites: [1], found: true })
    seen.length = 0
    const r = await p.assistants.ask(T, 'help-desk', { message: 'How long can I send a parcel back?', by: 'dana@client.test' })
    expect(r.turn).toMatchObject({ role: 'assistant', status: 'done', text: 'You can send it back within 30 days [1].' })
    expect(r.turn.reply!.sources[0]).toMatchObject({ base: 'help-articles', document: 'returns', title: 'Returns' })
    const run = (await p.services.runs.get(T, r.turn.runId!))!
    expect(run.run).toMatchObject({ workflow: 'help-chat', status: 'finished', trigger: 'chat' })
    // the run started with the settings of the assistant, and the box of the generated workflow read them
    expect((run.run.input as AssistantTurnInput).settings).toMatchObject({ knowledge: ['help-articles', 'faq'], model: 'script' })
    const prompt = seen.find((q) => q.meta?.promptKey === 'assistant.answer')!.prompt
    expect(prompt).toContain('Answer briefly and kindly, from the help articles only.')
    expect(prompt).toContain('A parcel can be sent back within 30 days.')
  })
})

describe('a process with assistants beside it', () => {
  it('makes the one that is ready at once, on a workflow of its own, and waits with the one whose table is not there', async () => {
    const r = (await setUp(INTAKE))!
    expect(r.collections.made).toEqual(['handbook'])
    expect(r.assistants).toEqual({ made: ['staff-help'], there: [], waiting: [{ name: 'order-desk', why: 'the workspace does not have the table "orders" yet' }] })
    expect(await p.assistants.get(T, 'staff-help')).toMatchObject({ workflow: 'assistant-staff-help', settings: { knowledge: ['handbook'], show: { customer: 'none' } } })
    expect((await p.services.deployments.labels(T, 'assistant-staff-help')).live).toBeTruthy()
    expect(r.notes).toContain('The assistant "order-desk" is not made yet: the workspace does not have the table "orders" yet. It is made the next time this folder is set up after that.')
  })

  it('makes the other one once the table is applied', async () => {
    const declared = parseClientTables('tables:\n  orders:\n    columns: { order_no: text, status: text }\n    key: [order_no]\n')
    const plan = await p.services.clientTables.plan(T, 'order-intake', declared)
    await p.services.clientTables.apply(T, 'order-intake', declared, { hash: plan.hash, by: 'owner@test' })
    expect((await workspaceFacts(p, T)).tables).toEqual(['orders'])
    const r = (await setUp(INTAKE))!
    expect(r.assistants).toEqual({ made: ['order-desk'], there: ['staff-help'], waiting: [] })
    expect(await p.assistants.get(T, 'order-desk')).toMatchObject({ workflow: 'assistant-order-desk', settings: { knowledge: [], tables: ['orders'] } })
  })
})

describe('a file that was changed by hand and is not right', () => {
  const entry = { name: 'manuals', title: 'Manuals', why: 'The machine manuals.' }
  it('stops the setup with words that name the file, and makes nothing', async () => {
    const before = await names()
    await expect(applyDocumentsChat(p, T, { folder: 'x', files: { knowledge: { knowledge: [{ ...entry, settings: { chunk: { by: 'pages' } } }] } } })).rejects.toThrow(/^knowledge\.yaml: the settings of the collection "manuals" are not right/)
    await expect(applyDocumentsChat(p, T, { folder: 'x', files: { knowledge: { knowledge: [{ ...entry, settings: { search: { methods: ['meaning'] } } }] } } })).rejects.toThrow(/^knowledge\.yaml: the collection "manuals" asks for search by meaning/)
    await expect(applyDocumentsChat(p, T, { folder: 'x', files: { knowledge: { knowledge: [{ title: 'No name' }] } } })).rejects.toThrow(/^knowledge\.yaml is not right: knowledge\.0\.name/)
    await expect(applyDocumentsChat(p, T, { folder: 'x', files: { assistants: { assistants: [{ name: 'Front Desk', title: 'x', why: 'y' }] } } })).rejects.toThrow(/^assistants\.yaml is not right: assistants\.0\.name/)
    expect(await names()).toEqual(before)
  })

  it('is told when the file itself cannot be read', async () => {
    const dir = join(scratch, 'broken')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'knowledge.yaml'), 'knowledge: [\n  - name: x\n')
    await expect(setUpDocumentsChat(p, T, 'broken', dir)).rejects.toThrow(/knowledge\.yaml cannot be read/)
  })

  it('tells about an assistant the service refuses, and goes on', async () => {
    const r = await applyDocumentsChat(p, T, { folder: 'x', files: { assistants: { assistants: [{ name: 'lost', title: 'Lost', why: 'Reads a collection that is not there.', workflow: 'assistant-lost', settings: { knowledge: ['no-such-collection'] } }] } } })
    expect(r.assistants.made).toEqual([])
    expect(r.assistants.waiting).toMatchObject([{ name: 'lost' }])
    expect(r.assistants.waiting[0]!.why).toMatch(/no-such-collection/)
  })
})
