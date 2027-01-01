import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@ap/ai-providers'
import { createConsoleApp, createConsoleContext, type ConsoleContext } from '../apps/console/src/index.ts'

/**
 * Review of section 10, through the routes of the console.
 *
 * 1. A test run of a folder that has no draft yet deploys the folder first, and that deploy sets up the folder's
 *    collections and assistants. The answer of Deploy tells what was made (documentsAndChat). The answer of the test
 *    run has to tell it too, or the test run has to make nothing: an assistant that other products can reach must not
 *    appear in a workspace without a word because somebody pressed "test".
 * 2. The owner takes the assistant out again, but had changed assistants.yaml by hand. Generate keeps the file, and
 *    the next Deploy makes the assistant the owner took out. The owner has to be told that in plain words.
 *
 * The provider is scripted. Nothing asks a real model.
 */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const T = 'demo-shop'
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let token = ''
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
const noChat = (assistant: string) => ({
  say: 'No assistant then. The questions are answered by mail only.',
  spec_patch: { needs: { assistant: false, api: false, why: 'The questions come by mail and are answered by mail, so nobody chats and nothing calls in. The answers are in the articles.' }, assistants: [{ name: assistant, remove: true }] },
})

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'rtr-'))
  const scripted = new ScriptedProvider([mail('site-mail', 'site-help', 'site-articles'), mail('desk-mail', 'desk-help', 'desk-articles'), noChat('desk-help')])
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH }, extraProviders: [scripted], modelFetch: async () => Response.json({ data: [] }) })
  app = createConsoleApp(c)
  await c.p.accounts.createUser({ email: 'owner@test.local', password: 'a long test passphrase', role: 'agency-owner' })
  token = (await c.p.accounts.login('owner@test.local', 'a long test passphrase')).token
}, 60000)
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('a test run of a folder that was generated and never deployed', () => {
  it('makes no assistant that other products can reach, or its answer says what was set up', async () => {
    const first = await call('POST', '/api/interviews', { client: 'Site Mail', provider: 'scripted', blueprint: 'none', text: 'Questions come by mail and we answer them from our articles. Our shop site also asks an assistant.' })
    expect(first.status).toBe(200)
    expect((await call('POST', `/api/interviews/${first.body.interview.id}/generate`)).status).toBe(200)
    expect((await c.p.assistants.list(T)).map((a) => a.name)).not.toContain('site-help')

    const run = await call('POST', '/api/workflows/site-mail/test-run', { input: { messageId: '<r1@example.test>', from: 'a@example.test', subject: 'When do you deliver?', body: 'When do you deliver?' } })
    expect(run.status, JSON.stringify(run.body)).toBe(202)
    expect(run.body.deployedNow).toBe(true)

    const made = (await c.p.assistants.list(T)).find((a) => a.name === 'site-help')
    const told = JSON.stringify(run.body).includes('site-help')
    expect(!made || told, `the test run made the assistant "site-help" (api: ${made?.settings.api}) and answered only: ${JSON.stringify(run.body)}`).toBe(true)
  })
})

describe('the owner takes the assistant out after changing assistants.yaml by hand', () => {
  const dir = () => join(scratch, 'clients', T, 'desk-mail')

  it('the next Deploy does not make the assistant the owner took out, or says that it made it from a file the spec no longer asks for', async () => {
    const first = await call('POST', '/api/interviews', { client: 'Desk Mail', provider: 'scripted', blueprint: 'none', text: 'Questions come by mail and we answer them from our articles. Our shop site also asks an assistant.' })
    expect(first.status).toBe(200)
    const id = first.body.interview.id
    expect((await call('POST', `/api/interviews/${id}/generate`)).status).toBe(200)
    // a small change by hand: the title of the assistant
    const file = join(dir(), 'assistants.yaml')
    writeFileSync(file, readFileSync(file, 'utf8').replace('title: Site help', 'title: Site help desk'))

    const corrected = await call('POST', `/api/interviews/${id}/turn`, { provider: 'scripted', text: 'No, we do not want an assistant, and nothing calls in. Mail only.' })
    expect(corrected.status).toBe(200)
    expect(corrected.body.interview.messages.at(-1).text).toContain('no chat assistant and no routes for other products')
    const again = await call('POST', `/api/interviews/${id}/generate`)
    expect(again.status).toBe(200)
    expect(again.body.report.kept).toContain('assistants.yaml')
    expect(existsSync(file)).toBe(true)

    const dep = await call('POST', '/api/clients/desk-mail/deploy')
    expect(dep.status).toBe(201)
    const made = (await c.p.assistants.list(T)).find((a) => a.name === 'desk-help')
    const notes: string[] = dep.body.documentsAndChat?.notes ?? []
    const told = notes.some((n) => n.includes('desk-help') && /spec|decision|no longer|by hand|took out/i.test(n))
    expect(!made || told, `the owner read "no chat assistant and no routes for other products"; Deploy made "desk-help" with api ${made?.settings.api} and said only: ${JSON.stringify(notes)}`).toBe(true)
  })
})
