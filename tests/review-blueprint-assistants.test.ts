/**
 * Review: the console route that makes the chat assistants of a blueprint, POST /api/workflows/:name/assistants,
 * and what docs/blueprints.md says about the other ways a workflow goes live.
 * The stand-in model answers; no real model is asked.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@ap/ai-providers'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, type ConsoleContext } from '../apps/console/src/index.ts'

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const PASS = 'a long test passphrase'
const BP = 'help-center-assistant'
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let token = ''

const call = async (tenant: string, method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-tenant-id': tenant }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, body: await res.json() as any }
}
const assistants = async (tenant: string) => (await call(tenant, 'GET', '/v1/assistants')).body.assistants.map((a: any) => a.name as string)
const workspace = async (id: string) => void (await c.p.accounts.createWorkspace({ id, name: id }, 'test'))
/** Takes the example in the console as a person does: a test run makes the draft, and the draft is moved to live. */
const takeAndGoLive = async (tenant: string) => {
  expect((await call(tenant, 'POST', `/api/workflows/${BP}/test-run`, {})).status).toBe(202)
  await c.p.worker.drain()
  const draft = (await c.p.services.deployments.labels(tenant, BP)).draft!.bundleId
  expect((await call(tenant, 'POST', `/v1/workflows/${BP}/labels`, { label: 'live', bundleId: draft })).status).toBe(200)
}

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'rv-'))
  const reply = { say: 'ok', spec_patch: {}, checklist: {}, questions: [], ready: true }
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH }, extraProviders: [new ScriptedProvider([reply, reply])] })
  app = createConsoleApp(c)
  await ensureFirstOwner(c, { email: 'owner@test.local', password: PASS })
  token = (await c.p.accounts.login('owner@test.local', PASS)).token
}, 60_000)
afterAll(async () => {
  await c?.close()
  if (scratch) rmSync(scratch, { recursive: true, force: true })
})

describe('the route that makes the assistants of a blueprint', () => {
  it('makes nothing in a workspace that never took the blueprint', async () => {
    const T = 'rv-never'
    await workspace(T)
    const before = { collections: (await c.p.knowledge.list(T)).map((b) => b.name), connections: (await c.p.services.connections.list(T)).map((x) => x.name) }
    expect(before).toEqual({ collections: [], connections: [] })
    // the workflow is not there at all: the answer says the assistant waits
    const r = await call(T, 'POST', `/api/workflows/${BP}/assistants`)
    expect(r.status).toBe(200)
    expect(r.body.made).toEqual([])
    // a route "for the assistants" that found nothing live has left the workspace as it was
    const after = await c.p.knowledge.list(T)
    expect(after.map((b) => ({ name: b.name, openToOtherProducts: b.api }))).toEqual([])
    expect((await c.p.services.connections.list(T)).map((x) => x.name)).toEqual([])
  }, 60_000)

  it('does not bring back an assistant that a person removed', async () => {
    const T = 'rv-removed'
    await workspace(T)
    await takeAndGoLive(T)
    expect((await call(T, 'POST', `/api/workflows/${BP}/assistants`)).body).toEqual({ made: ['help-chat'], waiting: [] })
    // the person does not want this chat (it is open to other products) and removes it
    expect((await call(T, 'DELETE', '/v1/assistants/help-chat')).status).toBe(200)
    expect(await assistants(T)).toEqual([])
    // later a new version is moved to live, and the screens call the route again
    const again = await call(T, 'POST', `/api/workflows/${BP}/assistants`)
    expect(again.body.made).toEqual([])
    expect(await assistants(T)).toEqual([])
  }, 60_000)

  it('makes one assistant when it is asked twice at once, and does not say that something is waiting', async () => {
    const T = 'rv-twice'
    await workspace(T)
    await takeAndGoLive(T)
    const [a, b] = await Promise.all([call(T, 'POST', `/api/workflows/${BP}/assistants`), call(T, 'POST', `/api/workflows/${BP}/assistants`)])
    expect(await assistants(T)).toEqual(['help-chat'])
    expect([...a.body.made, ...b.body.made]).toEqual(['help-chat'])
    expect([...a.body.waiting, ...b.body.waiting]).toEqual([])
  }, 60_000)
})

describe('docs/blueprints.md: "A version made live another way (the API, a script, a rollback) does not ask; the next test run of the example or of the folder does"', () => {
  it('holds for a folder that Ask AI wrote from the blueprint', async () => {
    const T = 'rv-folder'
    await workspace(T)
    const first = await call(T, 'POST', '/api/interviews', { client: 'shop', provider: 'scripted', text: 'customers ask us questions', blueprint: BP })
    await call(T, 'POST', `/api/interviews/${first.body.interview.id}/generate`)
    const deployed = await call(T, 'POST', '/api/clients/shop/deploy')
    const { workflow, bundleId } = deployed.body
    expect(deployed.body.assistantsWaiting).toHaveLength(1)
    // made live through the API, so the console route was not asked
    expect((await call(T, 'POST', `/v1/workflows/${workflow}/labels`, { label: 'live', bundleId })).status).toBe(200)
    expect(await assistants(T)).toEqual([])
    // the next test run of the folder
    const run = await call(T, 'POST', `/api/workflows/${workflow}/test-run`, { input: { message: 'How long does standard delivery take?' } })
    expect(run.status).toBe(202)
    await c.p.worker.drain()
    // Changed by the integrator: the reviewer's line here wanted the test run to make the assistant. The rule was
    // settled the other way (a test run makes nothing that a customer or another product can reach), so the run
    // says what waits, and the route that a screen calls makes it.
    expect(await assistants(T)).toEqual([])
    expect(run.body.assistantsWaiting.map((w: { name: string }) => w.name)).toEqual(['help-chat'])
    const made = await call(T, 'POST', `/api/workflows/${workflow}/assistants`)
    expect(made.body.made).toEqual(['help-chat'])
    expect(await assistants(T)).toEqual(['help-chat'])
  }, 90_000)
})
