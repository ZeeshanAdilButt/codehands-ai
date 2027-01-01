import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@ap/ai-providers'
import { createConsoleApp, createConsoleContext, type ConsoleContext } from '../apps/console/src/index.ts'

/**
 * The setup of a folder's documents and chat through the routes of the console: what a test run sets up and says,
 * what Deploy then makes, and how a person confirms a collection that was in the workspace before.
 *
 * The provider is scripted. Nothing asks a real model.
 */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const T = 'demo-shop'
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let token = ''
let scripted: ScriptedProvider
const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': T, authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

const mail = (name: string, assistant: string, base: string) => ({
  say: 'Questions that come by mail are answered from the articles. The site of the shop can also ask an assistant.',
  spec_patch: {
    name, title: 'Questions by mail', summary: 'Answers questions that come by mail from the articles.',
    trigger: { kind: 'email', description: 'A question arrives by email' },
    steps: [{ id: 'find_articles', label: 'Find the articles', kind: 'code', use: 'code/search-knowledge', config: { base }, inputs: { question: '$.trigger.subject' } }],
    needs: { documents: true, assistant: true, api: true, why: 'The answers are in the articles, customers ask in their own words, and the site of the shop calls the assistant.' },
    knowledge: [{ name: base, title: 'Articles', why: 'Every answer comes from them.', audience: 'customers' }],
    assistants: [{ name: assistant, title: 'Site help', why: 'Customers ask it on the site.', knowledge: [base], show: { customer: 'titles', admin: 'full' }, showWhy: 'The articles are written for customers.', api: true, apiWhy: 'The site of the shop calls it.' }],
  },
})
const input = { messageId: '<r1@example.test>', from: 'a@example.test', subject: 'When do you deliver?', body: 'When do you deliver?' }
const names = async () => ({ collections: (await c.p.knowledge.list(T)).map((k) => k.name), assistants: (await c.p.assistants.list(T)).map((a) => a.name) })
const generated = async (client: string) => {
  const first = await call('POST', '/api/interviews', { client, provider: 'scripted', blueprint: 'none', text: 'Questions come by mail and we answer them from our articles. Our shop site also asks an assistant.' })
  expect(first.status, JSON.stringify(first.body)).toBe(200)
  expect((await call('POST', `/api/interviews/${first.body.interview.id}/generate`)).status).toBe(200)
  return first.body.interview
}

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'fdr-'))
  scripted = new ScriptedProvider([mail('try-mail', 'try-help', 'try-articles'), mail('play-mail', 'play-help', 'play-articles'), mail('tariff-mail', 'tariff-help', 'tariffs')])
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH }, extraProviders: [scripted], modelFetch: async () => Response.json({ data: [] }) })
  app = createConsoleApp(c)
  await c.p.accounts.createUser({ email: 'owner@test.local', password: 'a long test passphrase', role: 'agency-owner' })
  token = (await c.p.accounts.login('owner@test.local', 'a long test passphrase')).token
}, 60000)
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('a test run of a folder that has no draft yet', () => {
  it('sets up the collection the run needs, makes no assistant, and its answer says both', async () => {
    await generated('Try Mail')
    const run = await call('POST', '/api/workflows/try-mail/test-run', { input })
    expect(run.status, JSON.stringify(run.body)).toBe(202)
    expect(run.body.deployedNow).toBe(true)
    expect(await names()).toEqual({ collections: ['try-articles'], assistants: [] })
    expect(run.body.documentsAndChat).toEqual({
      collections: { made: ['try-articles'], there: [], notMade: [] },
      assistants: { made: [], there: [], waiting: [{ name: 'try-help', why: 'a test run sets up the collections of the folder and makes no assistant' }] },
      notes: [
        'The collection "try-articles" is made and empty. Add its documents under Knowledge.',
        'The assistant "try-help" is not made yet: a test run sets up the collections of the folder and makes no assistant. It is made when the folder is deployed.',
      ],
    })
  })

  it('a second test run deploys nothing and says nothing of it', async () => {
    const run = await call('POST', '/api/workflows/try-mail/test-run', { input })
    expect(run.status).toBe(202)
    expect(run.body.deployedNow).toBe(false)
    expect(run.body.documentsAndChat).toBeUndefined()
    expect((await names()).assistants).toEqual([])
  })

  it('Deploy then makes the assistant, with the route the owner was told of', async () => {
    const dep = await call('POST', '/api/clients/try-mail/deploy')
    expect(dep.status, JSON.stringify(dep.body)).toBe(201)
    expect(dep.body.documentsAndChat.assistants.made).toEqual(['try-help'])
    expect((await c.p.assistants.get(T, 'try-help')).settings).toMatchObject({ api: true, knowledge: ['try-articles'], show: { customer: 'titles' } })
  })

  it('the first draft of the playground makes no assistant either, and says what it set up', async () => {
    await generated('Play Mail')
    const draft = await call('POST', '/api/workflows/play-mail/playground/draft')
    expect(draft.status, JSON.stringify(draft.body)).toBe(201)
    expect(draft.body.documentsAndChat.collections.made).toEqual(['play-articles'])
    expect(draft.body.documentsAndChat.assistants.waiting).toMatchObject([{ name: 'play-help' }])
    expect((await names()).assistants).toEqual(['try-help'])
  })
})

describe('the name of a collection is taken by one a person made', () => {
  it('Ask AI is told the name is taken, and the owner reads it', async () => {
    await c.p.knowledge.create(T, { name: 'tariffs', title: 'Internal tariffs', access: { readers: 'builders' } }, 'dana')
    const interview = await generated('Tariff Mail')
    const prompt = scripted.calls.at(-1)!.prompt
    expect(prompt).toContain('Collections of documents the workspace has already, which this system did not make: play-articles, tariffs, try-articles.')
    expect(interview.messages.at(-1).text).toContain('This workspace already has a collection with the name "tariffs", which this system did not make.')
  })

  it('Deploy is refused while a step would search it, says how to confirm, and changes nothing', async () => {
    const dep = await call('POST', '/api/clients/tariff-mail/deploy')
    expect(dep.status, JSON.stringify(dep.body)).toBe(409)
    expect(dep.body).toMatchObject({ confirm: ['tariffs'], folder: 'tariff-mail' })
    expect(dep.body.error).toContain('the collection "tariffs", which was in the workspace before this folder was set up')
    expect(dep.body.error).toContain('POST /api/clients/tariff-mail/documents-chat')
    expect(await c.p.services.deployments.labels(T, 'tariff-mail')).toEqual({})
    expect((await names()).assistants).not.toContain('tariff-help')
    // a test run would deploy the draft, so it is refused the same way
    const run = await call('POST', '/api/workflows/tariff-mail/test-run', { input })
    expect(run.status).toBe(409)
    expect(run.body).toMatchObject({ refusal: 'cannot-deploy', confirm: ['tariffs'], folder: 'tariff-mail' })
  })

  it('a person confirms the collection for this folder through the setup route, and the assistant is made', async () => {
    expect((await call('POST', '/api/clients/tariff-mail/documents-chat', { confirm: 'tariffs' })).status).toBe(400)
    const still = await call('POST', '/api/clients/tariff-mail/documents-chat')
    expect(still.body.assistants.waiting).toMatchObject([{ name: 'tariff-help' }])
    expect(still.body).toMatchObject({ toConfirm: ['tariffs'], folder: 'tariff-mail' })
    const done = await call('POST', '/api/clients/tariff-mail/documents-chat', { confirm: ['tariffs'] })
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body.assistants.made).toEqual(['tariff-help'])
    expect((await c.p.knowledge.get(T, 'tariffs')).title).toBe('Internal tariffs')
    // the next deploy asks nothing again
    const dep = await call('POST', '/api/clients/tariff-mail/deploy')
    expect(dep.body.documentsAndChat).toEqual({ collections: { made: [], there: ['tariffs'], notMade: [] }, assistants: { made: [], there: ['tariff-help'], waiting: [] }, notes: [] })
  })
})
