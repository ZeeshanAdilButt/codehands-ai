import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@ap/ai-providers'
import { createConsoleApp, createConsoleContext, type ConsoleContext } from '../src/index.ts'

/**
 * Ask AI builds a chat system with documents, from the interview to the deployed folder, through the routes of the
 * console. The provider is scripted: its one reply is what a model that follows the rules would send.
 */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const T = 'demo-shop'
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let scripted: ScriptedProvider
let token = ''
const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': T, authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

const REPLY = {
  say: 'Customers ask in a chat and get the answer from your help articles.',
  spec_patch: {
    name: 'help-chat', title: 'Help chat', summary: 'Answers customers from the help articles.',
    trigger: { kind: 'chat', description: 'A customer writes in the chat' },
    steps: [
      { id: 'answer', label: 'Answer', kind: 'agent', use: 'agents/assistant', purpose: 'Answers from the help articles.' },
      { id: 'handover', label: 'Does a person take over?', kind: 'decision', use: 'decisions/rules', config: { rules: ['data.handover exists'] }, inputs: { data: '$.nodes.answer' } },
      { id: 'person', label: 'A person answers', kind: 'review', use: 'reviews/person', inputs: { data: '$.nodes.answer.forPerson', why: '$.nodes.answer.handover.reason' } },
    ],
    edges: ['answer -> handover', 'handover.yes -> person'],
    needs: { documents: true, assistant: true, api: false, why: 'Customers ask in their own words, and the answers are in the help articles.' },
    knowledge: [{ name: 'help-articles', title: 'Help articles', holds: 'The articles of the help centre.', why: 'Every answer comes from them.', audience: 'customers', chunk: { by: 'paragraphs' }, settingsWhy: 'The articles are running text.' }],
    assistants: [{ name: 'help-desk', title: 'Help desk', why: 'Customers ask it how the product works.', knowledge: ['help-articles'], show: { customer: 'quotes', admin: 'full' }, showWhy: 'The articles are written for customers.' }],
  },
}

/** A process that answers questions by mail, with an assistant beside it that the owner then does not want. */
const MAIL = {
  say: 'Questions that come by mail are answered from the articles. Staff can also ask an assistant.',
  spec_patch: {
    name: 'faq-mail', title: 'Questions by mail', summary: 'Answers questions that come by mail from the articles.',
    trigger: { kind: 'email', description: 'A question arrives by email' },
    steps: [{ id: 'find_articles', label: 'Find the articles', kind: 'code', use: 'code/search-knowledge', config: { base: 'faq-articles' }, inputs: { question: '$.trigger.subject' } }],
    needs: { documents: true, assistant: true, api: false, why: 'The answers are in the articles, and staff also want to ask in their own words.' },
    knowledge: [{ name: 'faq-articles', title: 'Articles', why: 'Every answer comes from them.', audience: 'staff' }],
    assistants: [{ name: 'mail-desk', title: 'Mail desk', why: 'Staff ask it what the articles say.', knowledge: ['faq-articles'], show: { customer: 'none', admin: 'full' }, showWhy: 'Only staff use it.' }],
  },
}
const NO_CHAT = {
  say: 'No assistant then. The questions are answered by mail only.',
  spec_patch: { needs: { assistant: false, why: 'The questions come by mail and are answered by mail, so nobody chats. The answers are in the articles.' }, assistants: [{ name: 'mail-desk', remove: true }] },
}

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'cdc-'))
  scripted = new ScriptedProvider([REPLY, MAIL, NO_CHAT])
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH }, extraProviders: [scripted], modelFetch: async () => Response.json({ data: [] }) })
  app = createConsoleApp(c)
  await c.p.accounts.createUser({ email: 'owner@test.local', password: 'a long test passphrase', role: 'agency-owner' })
  token = (await c.p.accounts.login('owner@test.local', 'a long test passphrase')).token
}, 60000)
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('a chat system with documents, built in the console', () => {
  const dir = () => join(scratch, 'clients', T, 'help-chat')
  let id = ''

  it('tells the builder what the workspace has, and the owner what was decided', async () => {
    const first = await call('POST', '/api/interviews', { client: 'Help Chat', provider: 'scripted', blueprint: 'none', text: 'Customers ask us how the product works in the chat on our site. The answers are in our help articles.' })
    expect(first.status).toBe(200)
    id = first.body.interview.id
    // the tables are the ones this workspace really has (the demo workspace brings one)
    const tables = (await c.p.services.clientTables.applied(T)).map((t) => t.name).sort()
    expect(scripted.calls[0]!.prompt).toContain(`WORKSPACE: tables an assistant may read: ${tables.length ? tables.join(', ') : 'none yet'}. Embedding model for search by meaning: no.`)
    const said = first.body.interview.messages.at(-1)
    expect(said.text).toContain('My decision: this system needs a collection of documents to answer from, a chat assistant and no routes for other products.')
    expect(said.changes.map((x: { text: string }) => x.text)).toContain('Decided: documents yes, chat assistant yes, routes for other products no')
    expect(first.body.graph.nodes.map((n: { id: string }) => n.id)).toEqual(['start', 'answer', 'handover', 'person'])
  })

  it('generates the two files beside the workflow, and the workflow compiles with library boxes only', async () => {
    const gen = await call('POST', `/api/interviews/${id}/generate`)
    expect(gen.status).toBe(200)
    expect(gen.body.check).toMatchObject({ ok: true, needsCode: [] })
    for (const f of ['workflow.yaml', 'knowledge.yaml', 'assistants.yaml', 'spec.json']) expect(existsSync(join(dir(), f)), f).toBe(true)
    expect(readFileSync(join(dir(), 'assistants.yaml'), 'utf8')).toContain('workflow: help-chat')
    const files = (await call('GET', '/api/clients/help-chat/files')).body
    expect(JSON.stringify(files)).toContain('The collections of documents it answers from')
    // spec.json makes the same files again
    expect((await call('GET', '/api/clients/help-chat/rebuild-check')).body).toMatchObject({ ok: true, differs: [] })
  })

  it('deploying makes the collection, and says that the assistant waits for the workflow to be live', async () => {
    const dep = await call('POST', '/api/clients/help-chat/deploy')
    expect(dep.status).toBe(201)
    expect(dep.body.documentsAndChat).toMatchObject({
      collections: { made: ['help-articles'], there: [] },
      assistants: { made: [], waiting: [{ name: 'help-desk', why: 'the workflow "help-chat" is not live in this workspace yet' }] },
    })
    expect(dep.body.documentsAndChat.notes.join(' ')).toContain('The assistant "help-desk" is not made yet')
    expect(await c.p.knowledge.get(T, 'help-articles')).toMatchObject({ documents: 0, settings: { chunk: { by: 'paragraphs' } } })
    expect(await c.p.assistants.list(T)).toEqual([])
    // the draft was deployed with the prompts of the assistant box
    const draft = (await c.p.services.deployments.labels(T, 'help-chat')).draft!
    expect(Object.keys((await c.p.services.deployments.get(T, draft.bundleId))!.tuning.prompts)).toEqual(expect.arrayContaining(['assistant.answer']))
  })

  it('once the workflow is live, setting the folder up again makes the assistant, and a third time makes nothing', async () => {
    const draft = (await c.p.services.deployments.labels(T, 'help-chat')).draft!
    await c.p.services.deployments.setLabel(T, 'help-chat', 'live', draft.bundleId, { by: 'test' })
    const again = await call('POST', '/api/clients/help-chat/documents-chat')
    expect(again.status).toBe(200)
    expect(again.body).toMatchObject({ collections: { made: [], there: ['help-articles'] }, assistants: { made: ['help-desk'], there: [], waiting: [] } })
    expect(await c.p.assistants.get(T, 'help-desk')).toMatchObject({ workflow: 'help-chat', settings: { knowledge: ['help-articles'], show: { customer: 'quotes' } } })
    expect((await call('POST', '/api/clients/help-chat/documents-chat')).body).toMatchObject({ collections: { made: [] }, assistants: { made: [], there: ['help-desk'], waiting: [] } })
    expect((await call('POST', '/api/clients/help-chat/deploy')).body.documentsAndChat).toMatchObject({ collections: { made: [] }, assistants: { made: [], there: ['help-desk'] } })
  })

  it('a folder that does not exist is not set up', async () => {
    expect((await call('POST', '/api/clients/no-such-folder/documents-chat')).status).toBe(404)
  })
})

describe('a decision the owner corrects after Generate', () => {
  const dir = () => join(scratch, 'clients', T, 'faq-mail')

  it('takes assistants.yaml away again, so the next Deploy does not make the assistant the owner took out', async () => {
    const first = await call('POST', '/api/interviews', { client: 'Faq Mail', provider: 'scripted', blueprint: 'none', text: 'Questions come by mail and we answer them from our articles. Staff could also ask an assistant.' })
    expect(first.status).toBe(200)
    const id = first.body.interview.id
    expect((await call('POST', `/api/interviews/${id}/generate`)).status).toBe(200)
    expect(existsSync(join(dir(), 'assistants.yaml'))).toBe(true)

    const corrected = await call('POST', `/api/interviews/${id}/turn`, { provider: 'scripted', text: 'No, we do not want an assistant. Mail only.' })
    expect(corrected.status).toBe(200)
    expect(corrected.body.interview.messages.at(-1).text).toContain('My decision: this system needs a collection of documents to answer from, no chat assistant')
    const again = await call('POST', `/api/interviews/${id}/generate`)
    expect(again.status).toBe(200)
    expect(again.body.report.removed).toEqual(['assistants.yaml'])
    expect(again.body.changes.map((x: { text: string }) => x.text)).toContain('Removed the assistant "Mail desk" (mail-desk)')
    expect(existsSync(join(dir(), 'assistants.yaml'))).toBe(false)
    expect(existsSync(join(dir(), 'knowledge.yaml'))).toBe(true)
    expect((await call('GET', '/api/clients/faq-mail/rebuild-check')).body).toMatchObject({ ok: true, differs: [] })

    const dep = await call('POST', '/api/clients/faq-mail/deploy')
    expect(dep.status).toBe(201)
    expect(dep.body.documentsAndChat).toMatchObject({ collections: { made: ['faq-articles'] }, assistants: { made: [], there: [], waiting: [] } })
    expect((await c.p.assistants.list(T)).map((a) => a.name)).not.toContain('mail-desk')
  })
})
