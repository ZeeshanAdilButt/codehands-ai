import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@ap/ai-providers'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, type ConsoleContext } from '../src/index.ts'
import { blueprintUnder } from '../src/blueprint-assistants.ts'
import { blueprints } from '../../../blueprints/index.ts'

/**
 * A chat blueprint taken in the console: the console makes a draft of its workflow, so its assistant cannot be made
 * at that moment. It is made when the draft is moved to live, and until then the console says that it is waiting.
 * The stand-in model answers; no real model is asked.
 */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const PASS = 'a long test passphrase'
const T = 'chat-taker'
const BP = 'help-center-assistant'
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let token = ''

const call = async (method: string, path: string, body?: unknown, tenant = T) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-tenant-id': tenant },body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, body: await res.json() as any }
}
const assistants = async () => (await call('GET', '/v1/assistants')).body.assistants.map((a: any) => a.name as string)

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'ba-'))
  // the builder's turns are scripted: it keeps what the blueprint gave
  const reply = { say: 'ok', spec_patch: {}, checklist: {}, questions: [], ready: true }
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH }, extraProviders: [new ScriptedProvider([reply, reply, reply])] })
  app = createConsoleApp(c)
  await ensureFirstOwner(c, { email: 'owner@test.local', password: PASS })
  await c.p.accounts.createWorkspace({ id: T, name: 'Takes a chat' }, 'test')
  token = (await c.p.accounts.login('owner@test.local', PASS)).token
}, 60_000)
afterAll(async () => {
  await c?.close()
  if (scratch) rmSync(scratch, { recursive: true, force: true })
})

describe('a chat blueprint taken in the console', () => {
  let draft = ''

  it('has no assistant while its workflow is a draft, and the console says why', async () => {
    const r = await call('POST', `/api/workflows/${BP}/test-run`, {})
    expect(r.status).toBe(202)
    expect(r.body.assistantsWaiting).toEqual([{ name: 'help-chat', why: `the workflow "${BP}" is not live in this workspace yet` }])
    await c.p.worker.drain()
    expect(await assistants()).toEqual([])
    draft = (await c.p.services.deployments.labels(T, BP)).draft!.bundleId

    const early = await call('POST', `/api/workflows/${BP}/assistants`)
    expect(early.body).toEqual({ made: [], waiting: r.body.assistantsWaiting })
    expect(await assistants()).toEqual([])
  }, 60_000)

  it('makes the assistant once the draft is live, and the assistant answers', async () => {
    expect((await call('POST', `/v1/workflows/${BP}/labels`, { label: 'live', bundleId: draft })).status).toBe(200)
    const r = await call('POST', `/api/workflows/${BP}/assistants`)
    expect(r).toEqual({ status: 200, body: { made: ['help-chat'], waiting: [] } })
    expect(await assistants()).toEqual(['help-chat'])

    const asked = await call('POST', '/v1/assistants/help-chat/ask', { message: 'How long does standard delivery take?' })
    await c.p.worker.drain()
    const read = await call('GET', `/v1/conversations/${asked.body.conversation.id}`)
    const answer = read.body.turns.at(-1)
    expect(answer).toMatchObject({ role: 'assistant', status: 'done' })
    expect(answer.sources.length).toBeGreaterThan(0)
  }, 60_000)

  it('makes nothing twice', async () => {
    expect((await call('POST', `/api/workflows/${BP}/assistants`)).body).toEqual({ made: [], waiting: [] })
    expect(await assistants()).toEqual(['help-chat'])
  })

  it('has nothing to do for a workflow without an assistant', async () => {
    expect((await call('POST', '/api/workflows/order-intake/assistants')).body).toEqual({ made: [], waiting: [] })
    expect((await call('POST', '/api/workflows/no-such-workflow/assistants')).body).toEqual({ made: [], waiting: [] })
  })
})

describe('a chat blueprint taken with Ask AI, which writes a client folder', () => {
  const FOLDERS = 'chat-folders'
  /** Starts from the blueprint, generates the folder, deploys it as the draft and moves that live, as the screens do. */
  const take = async (client: string) => {
    const first = await call('POST', '/api/interviews', { client, provider: 'scripted', text: 'customers ask us questions', blueprint: BP }, FOLDERS)
    await call('POST', `/api/interviews/${first.body.interview.id}/generate`, undefined, FOLDERS)
    const deployed = await call('POST', `/api/clients/${client}/deploy`, undefined, FOLDERS)
    const { workflow, bundleId, assistantsWaiting } = deployed.body
    await call('POST', `/v1/workflows/${workflow}/labels`, { label: 'live', bundleId }, FOLDERS)
    const after = await call('POST', `/api/workflows/${workflow}/assistants`, undefined, FOLDERS)
    return { workflow: workflow as string, waiting: assistantsWaiting, after: after.body }
  }

  beforeAll(async () => {
    await c.p.accounts.createWorkspace({ id: FOLDERS, name: 'Takes with Ask AI' }, 'test')
  })

  it('makes the assistant after the draft of the folder went live', async () => {
    const r = await take('shop')
    expect(r.waiting).toEqual([{ name: 'help-chat', why: `the workflow "${BP}" is not live in this workspace yet` }])
    expect(r.after).toEqual({ made: ['help-chat'], waiting: [] })
  }, 60_000)

  it('says that a second workflow from the same blueprint gets no assistant of its own', async () => {
    const r = await take('second')
    expect(r.workflow).not.toBe(BP)
    expect(r.after).toEqual({ made: [], waiting: [{ name: 'help-chat', why: `an assistant of that name is there already and answers with the workflow "${BP}", so it was left as it is` }] })
  }, 60_000)

  it('is told by a try in the Playground that the assistant waits, and a try makes none, when the draft went live without the console', async () => {
    const W = 'chat-live-by-api'
    await c.p.accounts.createWorkspace({ id: W, name: 'Goes live by the API' }, 'test')
    const names = async () => (await call('GET', '/v1/assistants', undefined, W)).body.assistants.map((a: any) => a.name as string)
    const first = await call('POST', '/api/interviews', { client: 'tryout', provider: 'scripted', text: 'customers ask us questions', blueprint: BP }, W)
    await call('POST', `/api/interviews/${first.body.interview.id}/generate`, undefined, W)
    const { workflow, bundleId, assistantsWaiting } = (await call('POST', '/api/clients/tryout/deploy', undefined, W)).body
    expect(assistantsWaiting).toHaveLength(1)
    // the API's own route: no screen asked for the assistants afterwards
    expect((await call('POST', `/v1/workflows/${workflow}/labels`, { label: 'live', bundleId }, W)).status).toBe(200)
    expect(await names()).toEqual([])
    const tried = await call('POST', `/api/workflows/${workflow}/playground/run`, { input: { message: 'How long does standard delivery take?' } }, W)
    expect(tried.status).toBe(202)
    expect(tried.body.assistantsWaiting).toEqual([{ name: 'help-chat', why: 'a test run makes no assistant' }])
    await c.p.worker.drain()
    expect(await names()).toEqual([])
    // a test run says the same and makes none either
    const run = await call('POST', `/api/workflows/${workflow}/test-run`, { input: { message: 'How long does standard delivery take?' } }, W)
    expect(run.body.assistantsWaiting).toEqual([{ name: 'help-chat', why: 'a test run makes no assistant' }])
    await c.p.worker.drain()
    expect(await names()).toEqual([])
    // the screens' own route after a move to live makes it, and so does Deploy
    expect((await call('POST', `/api/workflows/${workflow}/assistants`, undefined, W)).body).toEqual({ made: ['help-chat'], waiting: [] })
  }, 60_000)

  it('deploys with the reason at once when the assistant of that name answers with another workflow', async () => {
    const dep = await call('POST', '/api/clients/second/deploy', undefined, FOLDERS)
    expect(dep.body.assistantsWaiting).toEqual([{ name: 'help-chat', why: `an assistant of that name is there already and answers with the workflow "${BP}", so it was left as it is` }])
  }, 60_000)
})

describe('a chat assistant of a blueprint that a person removed', () => {
  const GONE = 'chat-removed'

  it('is not made again by a later move to live or test run, and the route says that it was removed', async () => {
    await c.p.accounts.createWorkspace({ id: GONE, name: 'Removes the chat' }, 'test')
    expect((await call('POST', `/api/workflows/${BP}/test-run`, {}, GONE)).status).toBe(202)
    await c.p.worker.drain()
    const draft = (await c.p.services.deployments.labels(GONE, BP)).draft!.bundleId
    await call('POST', `/v1/workflows/${BP}/labels`, { label: 'live', bundleId: draft }, GONE)
    expect((await call('POST', `/api/workflows/${BP}/assistants`, undefined, GONE)).body).toEqual({ made: ['help-chat'], waiting: [] })
    expect((await call('DELETE', '/v1/assistants/help-chat', undefined, GONE)).status).toBe(200)

    // the screens ask again after every move to live
    expect((await call('POST', `/api/workflows/${BP}/assistants`, undefined, GONE)).body).toEqual({ made: [], waiting: [], removed: ['help-chat'] })
    // a test run prepares the workspace too, and it is not waiting for anything
    const run = await call('POST', `/api/workflows/${BP}/test-run`, {}, GONE)
    expect(run.status).toBe(202)
    expect(run.body.assistantsWaiting).toBeUndefined()
    await c.p.worker.drain()
    expect((await call('GET', '/v1/assistants', undefined, GONE)).body.assistants).toEqual([])
  }, 60_000)
})

describe('a blueprint whose workflow runs under another name', () => {
  const bp = blueprints.find((b) => b.meta.name === BP)!

  it('points its assistant and the access of its collection at that name', () => {
    const as = blueprintUnder(bp, 'shop-chat')
    expect(as.assistants.map((a) => a.workflow)).toEqual(['shop-chat'])
    expect(as.knowledge[0]!.access!.workflows).toEqual(['shop-chat'])
    // the blueprint itself is not changed
    expect(bp.assistants[0]!.workflow).toBe(BP)
    expect(bp.knowledge[0]!.access!.workflows).toEqual([BP])
  })

  it('is the blueprint itself under its own name', () => {
    expect(blueprintUnder(bp, BP)).toBe(bp)
  })
})
