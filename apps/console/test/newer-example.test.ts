import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { WorkflowIR } from '@ap/core'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, type ConsoleContext } from '../src/index.ts'

/** An installed app keeps the example it was started with. After an update the screen offers the newer one. */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const PASS = 'a long test passphrase'
const T = 'demo-shop'
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let token = ''

const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-tenant-id': T }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, body: await res.json() as any }
}
const behind = async () => (await call('GET', '/api/workflows/order-intake/playground')).body.behind
const labels = () => c.p.services.deployments.labels(T, 'order-intake')

/** The example before it looked for repeats. */
const older = (ir: WorkflowIR): WorkflowIR => {
  const { numbered: _n, seen: _s, again: _a, ...nodes } = structuredClone(ir.nodes)
  nodes.create!.in = { order: { first: ['$.nodes.desk.data', '$.nodes.verify'] } } as WorkflowIR['nodes'][string]['in']
  const gone = ['numbered', 'seen', 'again']
  const kept = ir.edges.filter((e) => !gone.includes(e.from) && !gone.includes(e.to))
  const to = (from: string, port: string) => ({ ...ir.edges.find((e) => e.from === from && e.to === 'numbered')!, from, port, to: 'create' })
  return { ...ir, nodes, edges: [...kept, to('safe', 'yes'), to('desk', 'approved')] } as WorkflowIR
}

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'ne-'))
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH } })
  app = createConsoleApp(c)
  await ensureFirstOwner(c, { email: 'owner@test.local', password: PASS })
  token = (await c.p.accounts.login('owner@test.local', PASS)).token
}, 60_000)
afterAll(async () => {
  await c?.close()
  if (scratch) rmSync(scratch, { recursive: true, force: true })
})

describe('an example that a newer Code Hands AI changed', () => {
  it('says nothing right after the first start', async () => {
    expect((await labels()).live).toBeTruthy()
    expect(await behind()).toBeNull()
  })

  it('is offered, and becomes the draft with the prompts and models in use, while live stays', async () => {
    const d = c.p.services.deployments
    const now = (await d.get(T, (await labels()).live!.bundleId))!
    const old = await d.createBundle(T, { workflow: 'order-intake', ir: older(now.ir), codeRef: 'local', by: 'seed', tuning: { prompts: now.tuning.prompts, nodeConfig: { read: { model: 'fake-fast' } } } })
    await d.promote(T, 'order-intake', old.id, 'live', { by: 'seed' })
    expect(await behind()).toMatchObject({ example: true, bundleId: old.id })

    const r = await call('POST', '/api/workflows/order-intake/example', {})
    expect(r.status).toBe(201)
    const at = await labels()
    expect(at.draft!.bundleId).toBe(r.body.bundleId)
    expect(at.live!.bundleId).toBe(old.id)
    const draft = (await d.get(T, r.body.bundleId))!
    expect(Object.keys(draft.ir.nodes)).toEqual(expect.arrayContaining(['numbered', 'seen', 'again']))
    expect(draft.tuning).toMatchObject({ prompts: now.tuning.prompts, nodeConfig: { read: { model: 'fake-fast' } } })
    expect(await behind()).toBeNull()

    const run = await call('POST', '/api/workflows/order-intake/test-run', {})
    expect(run.status).toBe(202)
    await c.p.worker.drain()
    expect((await c.p.services.runs.get(T, run.body.runId))!.run.status).toBe('finished')
  })

  it('leaves a workflow of the same name alone when it was not made from the example', async () => {
    const d = c.p.services.deployments
    const now = (await d.get(T, (await labels()).draft!.bundleId))!
    const own = await d.createBundle(T, { workflow: 'order-intake', ir: older(now.ir), codeRef: 'import:order-intake', by: 'owner', tuning: { prompts: now.tuning.prompts } })
    await d.setLabel(T, 'order-intake', 'draft', own.id, { by: 'owner' })
    expect(await behind()).toBeNull()
  })

  it('has nothing to offer for a name that is not an example', async () => {
    expect((await call('POST', '/api/workflows/no-such-workflow/example', {})).status).toBe(404)
  })
})
