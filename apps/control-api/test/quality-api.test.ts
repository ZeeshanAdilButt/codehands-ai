import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { MemoryMailer } from '@ap/quality'
import { createApp, type Platform } from '../src/index.ts'
import { T } from '../../../tests/helpers.ts'
import { reviewedRuns, runMsg, triagePlatform } from '../../../tests/quality-helpers.ts'

let p: Platform
let app: ReturnType<typeof createApp>
let runs: Awaited<ReturnType<typeof reviewedRuns>>
const alertMail = new MemoryMailer()

const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.request(path, { method, headers: { authorization: 'Bearer k', 'x-tenant-id': T, 'x-role': 'owner', 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const GET = (path: string, h = {}) => call('GET', path, undefined, h)
const POST = (path: string, b?: unknown, h = {}) => call('POST', path, b ?? {}, h)
const staff = { 'x-role': 'client-staff' }

beforeAll(async () => {
  p = await triagePlatform({ alertMailer: alertMail })
  app = createApp(p, { apiKey: 'k' })
  runs = await reviewedRuns(p)
  const expected = { r1: 'refund', r2: 'other', r3: 'refund', r4: 'refund', r5: 'other', r6: 'refund' } as const
  for (const [k, label] of Object.entries(expected)) await POST(`/v1/runs/${(runs as any)[k]}/mark-correct`, { name: k, expected: { nodes: { sort: { label } } } })
})
afterAll(() => p.close())

describe('quality API: judges', () => {
  it('creates a judge, calibrates it, and lists the warning', async () => {
    expect((await POST('/v1/judges', { workflow: 'triage', nodeId: 'sort', name: 'j', model: 'fake-judge', prompt: 'x' }, staff)).status).toBe(403)
    expect((await POST('/v1/judges', { workflow: 'triage', nodeId: 'sort', name: 'j', model: 'fake-judge', prompt: 'no variables' })).status).toBe(400)
    const made = await POST('/v1/judges', { workflow: 'triage', nodeId: 'sort', name: 'sorted right', model: 'fake-judge', prompt: 'Input: {{input}}\nOutput: {{output}}' })
    expect(made.status).toBe(201)
    const id = made.body.id
    const cal = await POST(`/v1/judges/${id}/calibrate`)
    expect(cal.status).toBe(200)
    expect(cal.body).toMatchObject({ samples: 6, warning: true, confusion: { pass_pass: 2, pass_fail: 2, fail_pass: 0, fail_fail: 2 } })
    expect((await GET('/v1/judges/warnings')).body[0]).toMatchObject({ judgeId: id })
    expect((await GET(`/v1/judges/${id}`)).body).toMatchObject({ name: 'sorted right', currentVersion: 1, latest: { warning: true } })
    expect((await GET(`/v1/judges/${id}/calibrations`)).body).toHaveLength(1)
    expect((await POST(`/v1/judges/${id}/versions`, { prompt: 'JUDGE-V2 Input: {{input}}\nOutput: {{output}}' })).body.version).toBe(2)
    expect((await POST(`/v1/judges/${id}/calibrate`)).body).toMatchObject({ version: 2, agreement: 1, warning: false })
    expect((await GET('/v1/judges/warnings')).body).toEqual([])
    expect((await GET('/v1/judges/nope')).status).toBe(404)
  })

  it('keeps a judge with questions as a draft until somebody uses it', async () => {
    const at = { workflow: 'triage', nodeId: 'sort', model: 'fake-judge' }
    const checks = [{ id: 'right', question: 'Is the label right?' }]
    expect((await POST('/v1/judges', { ...at, name: 'nothing to ask' })).status).toBe(400)
    expect((await POST('/v1/judges', { ...at, name: 'two kinds', checks, prompt: '{{output}}' })).status).toBe(400)
    expect((await POST('/v1/judges', { ...at, name: 'odd', checks: [{ id: 'right' }] })).status).toBe(400)
    const { id } = (await POST('/v1/judges', { ...at, name: 'questions', checks, text: 'output.label' })).body
    expect((await GET(`/v1/judges/${id}`)).body).toMatchObject({ kind: 'checklist', versions: [{ checks: [{ id: 'right', must: true, origin: 'person' }], draft: false }] })
    expect(await POST(`/v1/judges/${id}/versions`, { checks: [...checks, { id: 'lower', question: 'Is it in small letters?', must: false }], text: 'output.label' })).toEqual({ status: 201, body: { version: 2, draft: true } })
    expect((await GET(`/v1/judges/${id}`)).body.currentVersion).toBe(1)
    expect((await POST(`/v1/judges/${id}/versions/2/use`, {}, staff)).status).toBe(403)
    expect((await POST(`/v1/judges/${id}/versions/two/use`)).status).toBe(400)
    expect((await POST(`/v1/judges/${id}/versions/2/use`)).body).toMatchObject({ version: 2, previous: 1 })
    expect((await GET(`/v1/judges/${id}`)).body.currentVersion).toBe(2)
    expect((await POST(`/v1/judges/${id}/compare-versions`, { a: 2, b: 2 })).status).toBe(400)
    expect((await POST(`/v1/judges/${id}/compare-runs`, { runA: runs.r1, runB: runs.r1 })).status).toBe(400)
    expect((await GET(`/v1/judges/${id}/verdicts`)).body).toEqual([])
    expect((await GET(`/v1/judges/${id}/verdicts?limit=x`)).status).toBe(400)
    expect((await GET(`/v1/judges/${id}/people`)).body).toMatchObject({ alpha: null, people: 1, sharedRuns: 0 })
  })

  it('takes a mark from each person, and shows the others only to somebody who has marked', async () => {
    const runId = await runMsg(p, 'hello')
    const at = `/v1/runs/${runId}/human-label`
    const [ana, ben] = [{ 'x-actor': 'ana' }, { 'x-actor': 'ben' }]
    expect((await call('PUT', at, { label: 'maybe' }, ana)).status).toBe(400)
    expect((await call('PUT', at, { label: 'fail', reasons: ['ugly'] }, ana)).status).toBe(400)
    expect((await call('PUT', at, { label: 'fail', reasons: ['tone'], note: 'too short' }, ana)).status).toBe(200)
    expect((await GET(at, ben)).body).toMatchObject({ label: 'fail', mine: null, people: 1, others: null })
    await call('PUT', at, { label: 'cannot tell' }, ben)
    expect((await GET(at, ben)).body).toMatchObject({ label: 'fail', mine: { label: 'cannot tell' }, people: 2, others: [{ label: 'fail', reasons: ['tone'], note: 'too short' }] })
  })

  it('lets anyone who reviews give a hand label', async () => {
    const r = await runMsg(p, 'refund too')
    expect((await GET(`/v1/runs/${r}/human-label`)).body).toMatchObject({ label: null })
    expect((await call('PUT', `/v1/runs/${r}/human-label`, { label: 'fail', note: 'wrong' }, staff)).status).toBe(200)
    expect((await GET(`/v1/runs/${r}/human-label`)).body).toMatchObject({ label: 'fail', note: 'wrong' })
    expect((await call('PUT', `/v1/runs/${r}/human-label`, { label: 'maybe' }, staff)).status).toBe(400)
    expect((await call('PUT', `/v1/runs/run_nope/human-label`, { label: 'pass' }, staff)).status).toBe(404)
    expect((await GET('/v1/runs/run_nope/human-label')).status).toBe(404)
  })
})

describe('quality API: proposals, clusters', () => {
  it('proposes with a score difference and approves into a new version', async () => {
    const made = await POST('/v1/workflows/triage/prompt-proposals', { key: 'sort.main', model: 'fake-proposer' })
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({ status: 'pending', scoreDiff: expect.any(Number) })
    expect(made.body.scoreDiff).toBeGreaterThan(0.3)
    expect((await GET('/v1/prompt-proposals?status=pending')).body.map((x: any) => x.id)).toContain(made.body.id)
    expect((await POST(`/v1/prompt-proposals/${made.body.id}/approve`, {}, staff)).status).toBe(403)
    const live = (await p.services.prompts.versions(T, 'sort.main')).find((v) => v.labels.includes('live'))!.version
    const ok = await POST(`/v1/prompt-proposals/${made.body.id}/approve`)
    expect(ok.body).toMatchObject({ label: 'proposed' })
    expect((await p.services.prompts.versions(T, 'sort.main')).find((v) => v.labels.includes('live'))!.version).toBe(live)
    expect((await POST(`/v1/prompt-proposals/${made.body.id}/approve`)).status).toBe(409)
    expect((await POST(`/v1/prompt-proposals/${made.body.id}/reject`)).status).toBe(409)
    expect((await GET('/v1/prompt-proposals/pp_nope')).status).toBe(404)
    expect((await POST('/v1/workflows/triage/prompt-proposals', { key: 'missing.key', model: 'm' })).status).toBe(404)
  })

  it('lists clusters worst first', async () => {
    await runMsg(p, 'EXPLODE 1')
    await runMsg(p, 'EXPLODE 2')
    const r = await GET('/v1/workflows/triage/failure-clusters?days=7')
    expect(r.status).toBe(200)
    expect(r.body.clusters[0]).toMatchObject({ kind: 'failed', count: 2, cause: 'cannot read message N' })
    expect(r.body.clusters[0].exampleRuns).toHaveLength(2)
  })
})

describe('quality API: alerts', () => {
  it('manages rules and evaluates them', async () => {
    expect((await POST('/v1/alert-rules', { type: 'review_waiting' }, { 'x-role': 'client-admin' })).status).toBe(403)
    expect((await POST('/v1/alert-rules', { type: 'nonsense' })).status).toBe(400)
    expect((await POST('/v1/alert-rules', { type: 'success_drop', autoRollback: true })).status).toBe(400)
    expect((await POST('/v1/alert-rules', { type: 'budget', channels: [{ kind: 'slack', url: 'http://x' }] })).status).toBe(400)
    const made = await POST('/v1/alert-rules', { type: 'review_waiting', params: { hours: 0.0001 }, channels: [{ kind: 'console' }, { kind: 'email', to: ['ops@example.test'] }] })
    expect(made.status).toBe(201)
    await p.root.forTenant(T).query(`insert into reviews (id, tenant_id, run_id, node_id, workflow, status, question, asked_at) values ('rev_api', $1, $2, 'sort', 'triage', 'asked', 'q', now() - interval '5 hours')`, [T, runs.r1])
    const ev = await POST('/v1/alerts/evaluate')
    expect(ev.body).toHaveLength(1)
    expect(ev.body[0].delivery.map((d: any) => d.ok)).toEqual([true, true])
    expect(alertMail.outbox).toHaveLength(1)
    const list = await GET('/v1/alerts?open=true')
    expect(list.body).toHaveLength(1)
    expect((await POST(`/v1/alerts/${list.body[0].id}/ack`)).status).toBe(200)
    expect((await GET('/v1/alerts?open=true')).body).toEqual([])
    expect((await call('PUT', `/v1/alert-rules/${made.body.id}`, { enabled: false })).status).toBe(200)
    expect((await GET('/v1/alert-rules')).body[0]).toMatchObject({ enabled: false, autoRollback: false })
    expect((await call('DELETE', `/v1/alert-rules/${made.body.id}`)).status).toBe(200)
    expect((await call('DELETE', `/v1/alert-rules/${made.body.id}`)).status).toBe(404)
    // the older monitoring endpoint still works
    expect((await GET('/v1/monitoring/alerts')).status).toBe(200)
  })
})

describe('quality API: schedules and cost', () => {
  it('creates, previews, pauses and removes a schedule', async () => {
    expect((await POST('/v1/schedules', { workflow: 'triage', name: 'x', cron: 'bad' })).status).toBe(400)
    expect((await POST('/v1/schedules', { workflow: 'triage', name: 'x', cron: '0 9 * * *', timezone: 'Nowhere/Land' })).status).toBe(400)
    const pv = await POST('/v1/schedules/preview', { cron: '0 9 * * *', timezone: 'Europe/Berlin', count: 3 })
    expect(pv.body.next).toHaveLength(3)
    const made = await POST('/v1/schedules', { workflow: 'triage', name: 'daily', cron: '0 9 * * *', timezone: 'Europe/Berlin', input: { text: 'refund' }, missedPolicy: 'skip' })
    expect(made.status).toBe(201)
    const id = made.body.id
    expect((await GET(`/v1/schedules/${id}`)).body).toMatchObject({ name: 'daily', paused: false, missedPolicy: 'skip', timezone: 'Europe/Berlin' })
    expect((await POST(`/v1/schedules/${id}/pause`)).status).toBe(200)
    expect((await GET('/v1/schedules?workflow=triage')).body[0].paused).toBe(true)
    expect((await POST(`/v1/schedules/${id}/resume`, {}, staff)).status).toBe(403)
    expect((await POST(`/v1/schedules/${id}/resume`)).status).toBe(200)
    expect((await call('PATCH', `/v1/schedules/${id}`, { missedPolicy: 'catch_up' })).status).toBe(200)
    expect((await POST('/v1/schedules/tick')).body).toEqual({ fired: 0, skipped: 0, deduped: 0 })
    expect((await call('DELETE', `/v1/schedules/${id}`)).status).toBe(200)
    expect((await GET(`/v1/schedules/${id}`)).status).toBe(404)
  })

  it('serves the cost dashboard, budgets and an estimate', async () => {
    await p.services.admin.upsertModel(T, { name: 'fake-sort', provider: 'fake', inputPerMTok: 1000, outputPerMTok: 1000 })
    await runMsg(p, 'refund priced', 'acme')
    const d = await GET('/v1/cost/dashboard')
    expect(d.status).toBe(200)
    expect(d.body.total.runs).toBeGreaterThan(5)
    expect(d.body.perClient.map((c: any) => c.client)).toContain('acme')
    expect((await GET('/v1/cost/dashboard?customer=acme')).body.perClient).toHaveLength(1)
    expect((await call('PUT', '/v1/cost/budgets', { scope: 'tenant', period: 'month', maxCostUsd: 100 }, staff)).status).toBe(403)
    expect((await call('PUT', '/v1/cost/budgets', { scope: 'client', period: 'month', maxCostUsd: 100 })).status).toBe(400)
    const b = await call('PUT', '/v1/cost/budgets', { scope: 'client', scopeRef: 'acme', period: 'month', maxCostUsd: 100, warnPercent: 50 })
    expect(b.status).toBe(200)
    expect((await GET('/v1/cost/budgets')).body[0]).toMatchObject({ scope: 'client', scopeRef: 'acme', state: 'ok' })
    expect((await call('DELETE', `/v1/cost/budgets/${b.body.id}`)).status).toBe(200)
    const e = await POST('/v1/workflows/triage/cost-estimate', { runsPerDay: 50 })
    expect(e.status).toBe(200)
    expect(e.body).toMatchObject({ basedOnCases: 6, runsPerDay: 50 })
    expect((await POST('/v1/workflows/none/cost-estimate', {})).status).toBe(400)
  })
})
