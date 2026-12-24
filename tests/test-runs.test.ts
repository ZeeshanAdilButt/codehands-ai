import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createApp, createPlatform, seedOrderIntake, type Platform } from '@ap/control-api'
import { MIGRATIONS } from '@ap/adapters'

/** Draft, staging and test runs are real runs that never count as live, and client roles start only the live version. */

const T = 'demo-shop'
let p: Platform
let app: ReturnType<typeof createApp>
let workflow: string

const call = async (role: string, method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { authorization: 'Bearer sekret', 'x-tenant-id': T, 'x-role': role, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const input = { messageId: '<t@x.example>', from: 'a@x.example', subject: 'hello', body: 'Where is my parcel?', attachments: [] }
const start = (role: string, label?: string) => call(role, 'POST', `/v1/workflows/${workflow}/runs`, { input, ...(label ? { label } : {}) })
const modeOf = async (id: string) => (await p.services.runs.get(T, id))!.run.mode
const costs = async () => (await call('client-staff', 'GET', '/v1/client/costs')).body

beforeAll(async () => {
  p = await createPlatform()
  const seed = await seedOrderIntake(p, T)
  workflow = 'order-intake'
  for (const label of ['draft', 'staging'] as const) await p.services.deployments.promote(T, workflow, seed.bundle.id, label)
  await p.services.connections.upsert(T, { name: 'erp', env: 'staging', kind: 'pglite', settings: { instance: 'erp-main' }, readOnly: true })
  app = createApp(p, { apiKey: 'sekret' })
})
afterAll(() => p.close())

describe('draft, staging and test runs', () => {
  it('only roles that build may choose a label other than live', async () => {
    for (const role of ['client-staff', 'client-admin']) {
      for (const label of ['draft', 'staging']) {
        const r = await start(role, label)
        expect(r.status, `${role} ${label}`).toBe(403)
      }
      expect((await start(role, 'live')).status).toBe(202)
      expect((await start(role)).status).toBe(202)
    }
    expect((await start('agency-builder', 'draft')).status).toBe(202)
  })

  it('stays out of what the client sees and counts, and can still become a test case', async () => {
    await p.worker.drain()
    const before = await costs()
    const overview = async () => (await call('client-staff', 'GET', '/v1/client/overview')).body.workflows[0].last7Days.runs
    const seen = await overview()

    const draft = (await start('agency-owner', 'draft')).body.runId
    const staging = (await start('agency-owner', 'staging')).body.runId
    const tried = (await p.services.ingress.api(T, workflow, input, { test: true })).runId
    await p.worker.drain()
    await p.engine.replay({ tenantId: T, sourceRunId: draft })

    // the label says which connections a run used: a console test of the live version uses the live ones
    const labelOf = async (id: string) => (await p.services.runs.get(T, id))!.run.label
    expect(await Promise.all([draft, staging, tried].map(labelOf))).toEqual(['draft', 'staging', 'live'])
    for (const id of [draft, staging, tried]) {
      expect(await modeOf(id)).toBe('test')
      expect((await call('client-staff', 'GET', `/v1/client/runs/${id}`)).status).toBe(404)
    }
    const after = await costs()
    expect(after.today).toEqual(before.today)
    expect(after.daily).toEqual(before.daily)
    expect(after.totalUsd).toBe(before.totalUsd)
    expect(await overview()).toBe(seen)
    await expect(p.services.tests.createCaseFromRun(T, draft, { name: 'from a draft run' })).resolves.toMatch(/^case_/)
  })

  it('counts the same runs today as the rest of the Costs screen', async () => {
    const c = await costs()
    expect(c.today.runs).toBe(c.byWorkflow.reduce((n: number, w: any) => n + w.runs, 0))
    const failed = await p.services.ingress.api(T, workflow, input, {})
    await p.root.forTenant(T).query(`update runs set status = 'failed' where id = $1`, [failed.runId])
    expect((await costs()).today.runs).toBe(c.today.runs + 1)
  })

  it('keeps the questions of test runs away from the client, its counts and the waiting alerts', async () => {
    const db = p.root.forTenant(T)
    const overview = async () => (await call('client-staff', 'GET', '/v1/client/overview')).body.openReviews
    const queue = async (role: string) => (await call(role, 'GET', '/v1/reviews')).body.length
    const [seen, mine, all] = [await overview(), await queue('client-staff'), await queue('agency-owner')]
    const tried = (await p.services.ingress.api(T, workflow, input, { test: true })).runId
    await db.query(`insert into reviews (id, tenant_id, run_id, node_id, workflow, question, status, asked_at) values ('rev_test_old', $1, $2, 'desk', 'test-only', 'ok?', 'asked', now() - interval '3 days')`, [T, tried])

    expect(await overview()).toBe(seen)
    expect(await queue('client-staff')).toBe(mine)
    expect(await queue('agency-owner')).toBe(all + 1)
    const rule = await p.quality.alerts.check(T, { workflow: 'test-only', type: 'review_waiting', params: { hours: 1 } })
    expect(rule).toEqual([])
    expect((await p.services.monitoring.alerts(T, { reviewWaitingHours: 1 })).filter((a) => a.workflow === 'test-only')).toEqual([])
    expect((await p.services.monitoring.workflowSummary(T, 'test-only')).openReviews).toBe(0)
    await db.query(`delete from reviews where id = 'rev_test_old'`)
  })

  it('marks old draft and console test runs as test runs, and leaves them readable', async () => {
    const db = p.root.forTenant(T)
    const old = (id: string, meta: object, key: string | null) => db.query(`insert into runs (id, tenant_id, workflow, status, mode, meta, dedupe_key) values ($1,$2,'old','finished','live',$3::jsonb,$4)`, [id, T, JSON.stringify(meta), key])
    await old('old_draft', { label: 'draft' }, null)
    await old('old_console', { label: 'live' }, 'api:console-test-1')
    await old('old_live', { label: 'live' }, 'api:req-9')
    await old('old_bare', {}, null)
    await p.root.exec(MIGRATIONS.find((m) => m.id === 26)!.sql())
    expect(await Promise.all(['old_draft', 'old_console', 'old_live', 'old_bare'].map(modeOf))).toEqual(['test', 'test', 'live', 'live'])
  })
})
