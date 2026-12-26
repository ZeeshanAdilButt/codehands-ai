import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { FakeMailbox, MemoryMailer } from '@ap/adapters'
import { parseWorkflowYaml } from '@ap/core'
import { createApp, createPlatform, loadEmails, seedOrderIntake, type Platform } from '@ap/control-api'

const T = 'demo-shop'
const PW = 'correct horse battery'
let p: Platform
let app: ReturnType<typeof createApp>
let staff: string
let agency: string

const get = async (token: string, path: string, h: Record<string, string> = {}) => {
  const r = await app.request(path, { headers: { authorization: `Bearer ${token}`, ...h } })
  return { status: r.status, body: await r.json().catch(() => null), text: '' }
}

beforeAll(async () => {
  p = await createPlatform({ accountCost: { N: 16, r: 8, p: 1 }, mailer: new MemoryMailer(), env: { AP_SUPPORT_CONTACT: 'help@agency.example.test' } })
  await seedOrderIntake(p, T)
  await p.root.forTenant(T).query('insert into recording_policies (tenant_id, policy) values ($1, $2::jsonb)', [T, JSON.stringify({ disabled: ['email'] })])
  const mailbox = new FakeMailbox(true)
  mailbox.deliver(...loadEmails())
  await p.services.ingress.pollMailbox(T, 'orders-mailbox', mailbox)
  await p.worker.drain()
  await p.accounts.createUser({ email: 'dana@demo.test', password: PW, role: 'client-staff', tenantId: T })
  await p.accounts.createUser({ email: 'owner@jiffy.test', password: PW, role: 'agency-owner' })
  staff = (await p.accounts.login('dana@demo.test', PW)).token
  agency = (await p.accounts.login('owner@jiffy.test', PW)).token
  app = createApp(p, { apiKey: 'k' })
})
afterAll(() => p.close())

describe('client view', () => {
  it('shows each workflow with its week: runs, what waits for the client, cost', async () => {
    const r = await get(staff, '/v1/client/overview')
    expect(r.status).toBe(200)
    const wf = r.body.workflows.find((w: any) => w.name === 'order-intake')
    expect(wf.live).toBe(true)
    expect(wf.last7Days.runs).toBeGreaterThanOrEqual(6)
    expect(wf.last7Days.waitingForYou).toBeGreaterThanOrEqual(2)
    expect(wf.openReviews).toBe(wf.last7Days.waitingForYou)
    expect(wf.last7Days.costUsd).toBeGreaterThan(0)
    expect(r.body.openReviews).toBe(wf.openReviews)
  })

  it('lists what is live or has really run for the client, never a workflow still being tried', async () => {
    const tried = await p.services.deployments.createBundle(T, { workflow: 'just-trying', ir: parseWorkflowYaml('workflow: just-trying\nnodes:\n  start: { use: triggers/manual }\nedges: []\n') })
    await p.services.deployments.setLabel(T, 'just-trying', 'draft', tried.id)
    await p.services.ingress.accept({ tenantId: T, workflow: 'just-trying', kind: 'api', payload: {}, dedupeKey: 'tried-once', label: 'draft' })
    await p.worker.drain()
    const names = (await get(staff, '/v1/client/overview')).body.workflows.map((w: any) => w.name)
    expect(names).toContain('order-intake')
    expect(names).not.toContain('just-trying')
  })

  it('gives the client someone to ask, and promises nobody was told about a failed run', async () => {
    expect((await get(staff, '/v1/client/overview')).body.support).toBe('help@agency.example.test')
    const id = (await get(staff, '/v1/client/runs')).body[0].id
    await p.root.query(`update runs set status = 'failed' where id = $1`, [id])
    const run = (await get(staff, `/v1/client/runs/${id}`)).body
    expect(run.support).toBe('help@agency.example.test')
    expect(run.note).toBe('This run could not finish. Contact your agency if you need it looked at.')
    await p.root.query(`update runs set status = 'finished' where id = $1`, [id])
  })

  it('lists runs in the client words and filters by state', async () => {
    const all = (await get(staff, '/v1/client/runs')).body
    expect(all.length).toBeGreaterThanOrEqual(6)
    expect(new Set(all.map((x: any) => x.state))).toEqual(new Set(['done', 'needs-you']))
    const waiting = (await get(staff, '/v1/client/runs?state=needs-you')).body
    expect(waiting.length).toBeGreaterThanOrEqual(2)
    expect(waiting.every((x: any) => x.state === 'needs-you')).toBe(true)
    expect((await get(staff, '/v1/client/runs?workflow=nothing')).body).toEqual([])
  })

  it('says which step waits for the client', async () => {
    const id = (await get(staff, '/v1/client/runs?state=needs-you')).body[0].id
    const run = (await get(staff, `/v1/client/runs/${id}`)).body
    expect(run.state).toBe('needs-you')
    expect(run.steps.find((s: any) => s.name === run.reviews.find((x: any) => x.state === 'open').step).state).toBe('needs-you')
    expect(run.steps.map((s: any) => s.state)).not.toContain('working')
  })

  it('shows one run as named steps with their state and the result, and the questions asked', async () => {
    const done = (await get(staff, '/v1/client/runs?state=done')).body[0]
    const r = (await get(staff, `/v1/client/runs/${done.id}`)).body
    expect(r.state).toBe('done')
    expect(r.steps.length).toBeGreaterThan(3)
    expect(r.steps.map((s: any) => s.name)).toContain('Read the order') // the box label, not the component id
    expect(r.result).toBeTruthy()
    const waiting = (await get(staff, '/v1/client/runs?state=needs-you')).body[0]
    const w = (await get(staff, `/v1/client/runs/${waiting.id}`)).body
    expect(w.result).toBeNull()
    expect(w.reviews[0]).toMatchObject({ state: 'open' })
    expect(w.reviews[0].question).toBeTruthy()
  })

  it('carries no code, prompts, model names, recorded calls, raw inputs or error text', async () => {
    const ids = (await get(staff, '/v1/client/runs')).body.map((x: any) => x.id)
    const blob = JSON.stringify([
      (await get(staff, '/v1/client/overview')).body,
      (await get(staff, '/v1/client/runs')).body,
      (await get(staff, '/v1/client/costs')).body,
      ...(await Promise.all(ids.map(async (id: string) => (await get(staff, `/v1/client/runs/${id}`)).body))),
    ])
    for (const banned of ['read-order.main', 'promptVersions', 'prompt', 'fake-', 'tokensIn', 'bundleId', 'call.model', 'codeRef', 'stack', 'actions/erp-create-order', 'use:']) {
      expect(blob, banned).not.toContain(banned)
    }
  })

  it('shows costs: today, by day, by workflow, and the daily limit when there is one', async () => {
    await p.services.budgets.set(T, 'tenant-day', { maxCostUsd: 5 })
    const c = (await get(staff, '/v1/client/costs?days=7')).body
    expect(c.today.dailyLimitUsd).toBe(5)
    expect(c.today.costUsd).toBeGreaterThan(0)
    expect(c.byWorkflow[0].workflow).toBe('order-intake')
    expect(c.totalUsd).toBeCloseTo(c.byWorkflow.reduce((n: number, w: any) => n + w.costUsd, 0))
    expect(c.daily.length).toBeGreaterThanOrEqual(1)
  })

  it('reads the number of days from the address: a word is a 400, and the window is one to 366 days', async () => {
    const bad = await get(staff, '/v1/client/costs?days=abc')
    expect(bad.status).toBe(400)
    expect(bad.body.error).toMatch(/days must be a number/)
    for (const days of ['0', '-5', '0.4', '100000']) expect([days, (await get(staff, `/v1/client/costs?days=${days}`)).status]).toEqual([days, 200])
    expect((await get(staff, '/v1/client/costs?days=0')).body.daily.length).toBeLessThanOrEqual(1)
  })

  it('lets staff answer the review queue, then the run moves on', async () => {
    const q = (await get(staff, '/v1/reviews')).body
    expect(q.length).toBeGreaterThanOrEqual(2)
    const item = q[0]
    const r = await app.request(`/v1/reviews/${item.id}/answer`, { method: 'POST', headers: { authorization: `Bearer ${staff}`, 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'rejected', comment: 'no thanks' }) })
    expect(r.status).toBe(200)
    await p.worker.drain()
    const run = (await get(staff, `/v1/client/runs/${item.runId}`)).body
    expect(run.reviews[0]).toMatchObject({ state: 'answered', answeredBy: 'dana@demo.test' }) // the actor is the signed-in person, not a header
    expect(run.state).not.toBe('needs-you')
  })

  it('shows no step still working in a run that was stopped', async () => {
    const waiting = (await get(staff, '/v1/client/runs?state=needs-you')).body[0]
    expect((await app.request(`/v1/runs/${waiting.id}/cancel`, { method: 'POST', headers: { authorization: `Bearer ${agency}`, 'x-tenant-id': T } })).status).toBe(200)
    const run = (await get(staff, `/v1/client/runs/${waiting.id}`)).body
    expect(run.state).toBe('stopped')
    expect(run.steps.map((s: any) => s.state)).not.toContain('working')
    expect(run.steps.map((s: any) => s.state)).toContain('stopped')
  })

  it('keeps the raw run, wiring and prompts away from client staff, but not from the agency', async () => {
    const id = (await get(staff, '/v1/client/runs')).body[0].id
    for (const path of [`/v1/runs/${id}`, `/v1/runs/${id}/events`, '/v1/runs', '/v1/workflows/order-intake', '/v1/prompts', '/v1/connections', '/v1/models', '/v1/budgets', '/v1/monitoring/order-intake', '/v1/components']) {
      expect((await get(staff, path)).status, path).toBe(403)
    }
    expect((await get(agency, `/v1/runs/${id}`, { 'x-tenant-id': T })).status).toBe(200)
    expect((await get(agency, '/v1/client/runs', { 'x-tenant-id': T })).status).toBe(200) // the agency can look at what the client sees
  })
})
