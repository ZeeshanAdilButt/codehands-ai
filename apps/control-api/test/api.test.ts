import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { removeDir, tempDir } from '../../../tests/tmp.ts'
import { join } from 'node:path'
import { createApp, createPlatform, seedOrderIntake, loadEmails, prepareBuildJobs, writeBuildJobs, WORKFLOW_FILE, type Platform } from '../src/index.ts'
import { parseWorkflowYaml } from '@ap/core'

const T = 'demo-shop'
let p: Platform
let app: ReturnType<typeof createApp>

const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.request(path, { method, headers: { 'x-tenant-id': T, 'x-role': 'owner', 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

beforeAll(async () => {
  p = await createPlatform()
  await seedOrderIntake(p, T)
  app = createApp(p, { apiKey: 'sekret' })
})
afterAll(() => p.close())

const auth = { authorization: 'Bearer sekret' }
const GET = (path: string, h = {}) => call('GET', path, undefined, { ...auth, ...h })
const POST = (path: string, b?: unknown, h = {}) => call('POST', path, b ?? {}, { ...auth, ...h })

describe('control API', () => {
  it('needs the key and a tenant', async () => {
    expect((await call('GET', '/v1/runs')).status).toBe(401)
    expect((await call('GET', '/v1/runs', undefined, { ...auth, 'x-tenant-id': '' })).status).toBe(400)
    expect((await call('GET', '/healthz')).body).toEqual({ ok: true })
    expect((await GET('/v1/runs', { 'x-role': 'wizard' })).status).toBe(400)
  })

  it('lists components with their contracts for the builder palette', async () => {
    const r = await GET('/v1/components')
    expect(r.status).toBe(200)
    expect(r.body.map((c: any) => c.name).sort()).toEqual(expect.arrayContaining(['actions/erp-create-order', 'actions/http-request', 'actions/send-email', 'agents/read-order', 'code/attachment-text', 'code/call-tool', 'code/link-fields', 'code/verify-erp', 'decisions/checks', 'decisions/fact-check', 'flow/for-each', 'reviews/person', 'routes/classify', 'triggers/email']))
    const classify = r.body.find((c: any) => c.name === 'routes/classify')
    expect(classify.portsFromConfig).toBe(true)
    expect(classify.input.properties.subject.type).toBe('string')
    expect(r.body.find((c: any) => c.name === 'reviews/person').ports).toEqual(['approved', 'rejected'])
  })

  it('serves a workflow, validates a draft, and lists what needs code', async () => {
    const wf = (await GET('/v1/workflows/order-intake')).body
    expect(wf.ir.workflow).toBe('order-intake')
    expect(wf.diagnostics.errors).toEqual([])
    const yaml = readFileSync(WORKFLOW_FILE, 'utf8')
    const ok = (await POST('/v1/workflows/validate', { yaml })).body
    expect(ok.ok).toBe(true)
    const broken = (await POST('/v1/workflows/validate', { yaml: yaml.replace('$.nodes.read }', '$.trigger.subject }') })).body
    expect(broken.ok).toBe(false)
    expect(broken.errors.join(' ')).toMatch(/box "verify", input "order"/)
    const missing = (await POST('/v1/workflows/validate', { yaml: yaml.replace('actions/erp-create-order', 'actions/not-built') })).body
    expect(missing.needsCode).toEqual([{ nodeId: 'create', use: 'actions/not-built' }])
    expect(missing.buildJobs[0].contract.input[0].field).toBe('order')
    expect((await GET('/v1/workflows/nope')).status).toBe(404)
    expect((await POST('/v1/workflows/validate', { yaml: 'not: [valid' })).status).toBe(400)
  })

  it('starts a run through the API, dedupes by request id, and shows it box by box', async () => {
    const m = loadEmails()[0]
    const input = { ...m, attachments: [] as unknown[] }
    // store the attachment first, the way ingress does for email
    const ref = `${T}/api/po.txt`
    await p.documents.put(ref, (m as any).attachments[0].data, { contentType: 'text/plain' })
    input.attachments = [{ filename: 'po.txt', contentType: 'text/plain', ref }]
    const a = await POST('/v1/workflows/order-intake/runs', { input, requestId: 'req-1' })
    const b = await POST('/v1/workflows/order-intake/runs', { input, requestId: 'req-1' })
    expect(a.status).toBe(202)
    expect(b.body).toEqual({ runId: a.body.runId, deduped: true })
    await p.worker.drain()
    const run = (await GET(`/v1/runs/${a.body.runId}`)).body
    expect(run.run.status).toBe('finished')
    expect(run.nodes.map((n: any) => n.nodeId)).toContain('create')
    const evs = (await GET(`/v1/runs/${a.body.runId}/events?after=5`)).body
    expect(evs[0].seq).toBe(6)
    const list = (await GET('/v1/runs?workflow=order-intake&status=finished')).body
    expect(list.some((r: any) => r.id === a.body.runId)).toBe(true)
    expect((await GET('/v1/runs/run_missing')).status).toBe(404)
  })

  it('streams a finished run as server-sent events', async () => {
    const id = (await GET('/v1/runs?status=finished')).body[0].id
    const res = await app.request(`/v1/runs/${id}/stream`, { headers: { 'x-tenant-id': T, 'x-role': 'owner', ...auth } })
    const text = await res.text()
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/)
    expect(text).toContain('event: run.requested')
    expect(text).toContain('event: run.finished')
  })

  it('takes a webhook and answers a review, which resumes the run', async () => {
    await p.services.ingress.defineSource(T, { name: 'hook', kind: 'webhook', workflow: 'order-intake' })
    const m = loadEmails()[1] as any
    const ref = `${T}/api/po2.txt`
    await p.documents.put(ref, m.attachments[0].data, { contentType: 'text/plain' })
    const hook = await call('POST', '/v1/ingress/hook', { ...m, attachments: [{ filename: 'po2.txt', contentType: 'text/plain', ref }] }, { ...auth, 'x-request-id': 'h1' })
    expect(hook.status).toBe(202)
    await p.worker.drain()
    const reviews = (await GET('/v1/reviews')).body
    const mine = reviews.find((r: any) => r.runId === hook.body.runId)
    expect(mine.question).toMatch(/order desk/)
    // where it stands, for people who may not open the run: names and states, never what went in or came out
    const one = (await GET(`/v1/reviews/${mine.id}`)).body
    expect(one.path.filter((s: any) => s.state === 'now').map((s: any) => s.id)).toEqual([mine.nodeId])
    expect(one.path[0]).toMatchObject({ state: 'done', label: expect.any(String) })
    expect(one.path.at(-1)).toMatchObject({ state: 'next', port: 'approved' })
    expect(one.path.every((s: any) => Object.keys(s).every((k) => ['id', 'label', 'kind', 'state', 'port', 'times', 'failed'].includes(k)))).toBe(true)
    expect(one.madeBy.lines).toBe('read')
    const ans = await POST(`/v1/reviews/${mine.id}/answer`, { decision: 'approved', changes: { lines: mine.data.lines.filter((l: any) => l.found) } }, { 'x-actor': 'dana', 'x-role': 'client-staff' })
    expect(ans.body.runId).toBe(hook.body.runId)
    await p.worker.drain()
    const run = (await GET(`/v1/runs/${hook.body.runId}`)).body
    expect(run.run.status).toBe('finished')
    expect(run.reviews[0]).toMatchObject({ status: 'answered', answeredBy: 'dana' })
    expect((await POST(`/v1/reviews/${mine.id}/answer`, { decision: 'approved' })).status).toBe(200) // answering twice is harmless
  })

  it('marks a run correct, replays it with a changed prompt, scores and promotes a bundle', async () => {
    const run = (await GET('/v1/runs?workflow=order-intake&status=finished&mode=live')).body.find((r: any) => r.trigger === 'api')
    const pick = (await POST(`/v1/runs/${run.id}/mark-correct`, { name: 'from the api', expected: { qty: 200 } }))
    expect(pick.status).toBe(201)
    expect((await GET('/v1/workflows/order-intake/tests')).body).toHaveLength(1)
    const prompt = (await GET('/v1/prompts/read-order.main')).body.versions[0].text
    const rep = await POST(`/v1/runs/${run.id}/replay`, { promptTexts: { 'read-order.main': prompt + '\nboxes of 10' } })
    expect(rep.body.status).toBe('finished')
    // a prompt edit: new version, new bundle, draft label
    const v = await POST('/v1/prompts/read-order.main/versions', { text: prompt, note: 'same text' })
    expect(v.body.version).toBe(2)
    const live = (await GET('/v1/workflows/order-intake/deployments')).body.labels.live.bundleId
    const nb = await POST('/v1/workflows/order-intake/bundles', { baseBundleId: live, prompts: { 'read-order.main': v.body.id } })
    expect(nb.status).toBe(201)
    const dep = (await GET('/v1/workflows/order-intake/deployments')).body
    expect(dep.labels.draft.bundleId).toBe(nb.body.id)
    const score = await POST(`/v1/workflows/order-intake/bundles/${nb.body.id}/score`)
    expect(score.status).toBe(200)
    expect(score.body.results).toHaveLength(1)
    const bad = await POST('/v1/workflows/order-intake/labels', { label: 'live', bundleId: nb.body.id, minScore: 0.99 })
    expect(bad.status).toBe(409)
    expect(bad.body.error).toMatch(/below the required|no test score/)
    const rb = await POST('/v1/workflows/order-intake/rollback', {})
    expect(rb.status).toBe(409)
    expect((await GET(`/v1/bundles/${nb.body.id}/test-results`)).body).toHaveLength(1)
  })

  it('refuses a bundle that does not compile, with every error listed', async () => {
    const yaml = readFileSync(WORKFLOW_FILE, 'utf8').replace('$.nodes.read }', '$.trigger.subject }').replace('$.trigger.body }', '$.trigger.nope }')
    const r = await POST('/v1/workflows/order-intake/bundles', { yaml })
    expect(r.status).toBe(400)
    expect(r.body.errors.length).toBeGreaterThanOrEqual(2)
    expect((await POST('/v1/workflows/other-name/bundles', { yaml: readFileSync(WORKFLOW_FILE, 'utf8') })).status).toBe(400)
  })

  it('applies roles: prompts need an admin, going live needs the owner', async () => {
    expect((await POST('/v1/prompts/x/versions', { text: 'hi' }, { 'x-role': 'client-staff' })).status).toBe(403)
    expect((await POST('/v1/prompts/x/versions', { text: 'hi' }, { 'x-role': 'client-admin' })).status).toBe(201)
    expect((await POST('/v1/workflows/order-intake/labels', { label: 'live', bundleId: 'x' }, { 'x-role': 'client-admin' })).status).toBe(403)
    expect((await POST('/v1/workflows/order-intake/bundles', {}, { 'x-role': 'client-admin' })).status).toBe(403)
  })

  it('serves memory, connections, models, budgets, monitoring, audit and the queue', async () => {
    const mem = await POST('/v1/memories', { scope: 'workflow', scopeRef: 'order-intake', text: 'Northwind quantities are in pieces.' })
    expect((await GET('/v1/memories?status=proposed')).body.map((m: any) => m.id)).toContain(mem.body.id)
    expect((await POST(`/v1/memories/${mem.body.id}/approve`, {}, { 'x-role': 'client-staff' })).status).toBe(403)
    expect((await POST(`/v1/memories/${mem.body.id}/approve`, {}, { 'x-role': 'client-admin', 'x-actor': 'boss' })).status).toBe(200)
    expect((await GET('/v1/memories?status=approved')).body[0]).toMatchObject({ scope: 'workflow', status: 'approved' })
    // widening an approved memory sends it back for approval
    const wide = await POST('/v1/memories', { scope: 'workflow', scopeRef: 'order-intake', text: 'Widen me.' })
    const admin = { 'x-role': 'client-admin', 'x-actor': 'boss' }
    await POST(`/v1/memories/${wide.body.id}/approve`, {}, admin)
    expect((await POST(`/v1/memories/${wide.body.id}/widen`, { to: 'global' }, admin)).status).toBe(200)
    const after = (await GET('/v1/memories?status=proposed')).body.find((m: any) => m.id === wide.body.id)
    expect(after).toMatchObject({ scope: 'global', status: 'proposed', approvedBy: null })
    await POST(`/v1/memories/${wide.body.id}/retire`, {}, admin)
    const conns = (await GET('/v1/connections')).body
    expect(conns.map((c: any) => c.name).sort()).toEqual(['erp', 'erp-api'])
    expect(JSON.stringify(conns)).not.toMatch(/password|secret-value/)
    expect((await call('PUT', '/v1/connections/crm', { kind: 'fetch', settings: { baseUrl: 'https://crm.example' }, readOnly: true, secretRef: 'AP_CONNECTION_CRM' }, auth)).status).toBe(200)
    expect((await call('PUT', '/v1/models/fake-big', { provider: 'fake', inputPerMTok: 1, outputPerMTok: 2, fallback: 'fake-fast' }, auth)).status).toBe(200)
    expect((await GET('/v1/models')).body.map((m: any) => m.name)).toContain('fake-big')
    expect((await call('PUT', '/v1/budgets/tenant-day', { maxCostUsd: 3 }, auth)).status).toBe(200)
    expect((await GET('/v1/budgets')).body.limits.length).toBeGreaterThan(1)
    const mon = (await GET('/v1/monitoring/order-intake')).body
    expect(mon.summary.finished).toBeGreaterThan(0)
    expect(mon.byBox.some((b: any) => b.nodeId === 'read')).toBe(true)
    expect(Array.isArray((await GET('/v1/monitoring/alerts')).body)).toBe(true)
    expect((await GET('/v1/audit')).body.some((a: any) => a.action === 'memory.approved' && a.actor === 'boss')).toBe(true)
    expect((await GET('/v1/queue')).body).toBeTypeOf('object')
    expect((await GET('/v1/workflows')).body[0].name).toBe('order-intake')
  })

  it('isolates tenants', async () => {
    await p.services.admin.ensureTenant('other')
    expect((await GET('/v1/runs', { 'x-tenant-id': 'other' })).body).toEqual([])
    expect((await GET('/v1/workflows', { 'x-tenant-id': 'other' })).body).toEqual([])
  })
})

describe('builder stub', () => {
  it('prepares one job per box with no component, with its contract, and writes nothing else', async () => {
    const ir = parseWorkflowYaml(readFileSync(WORKFLOW_FILE, 'utf8'))
    ir.nodes.reply = { use: 'actions/send-reply', label: 'Reply to the sender', config: { template: 'received' }, in: { to: '$.trigger.from', note: '$.nodes.kind.label' } } as any
    ir.nodes.stats = { use: 'code/count-lines', in: { order: '$.nodes.read' }, config: {} } as any
    ir.nodes.verify.in.extra = '$.nodes.stats.total' as any
    const jobs = prepareBuildJobs(ir, p.registry)
    expect(jobs.map((j) => j.use).sort()).toEqual(['actions/send-reply', 'code/count-lines'])
    const reply = jobs.find((j) => j.nodeId === 'reply')!
    expect(reply.kind).toBe('action')
    expect(reply.contract.input).toEqual([
      { field: 'to', from: '$.trigger.from', schema: expect.objectContaining({ type: 'string' }) },
      { field: 'note', from: '$.nodes.kind.label', schema: expect.objectContaining({ type: 'string' }) },
    ])
    expect(reply.closest[0].name).toBe('actions/erp-create-order')
    expect(reply.expectedFiles).toContain('components/actions/send-reply/component.ts')
    const stats = jobs.find((j) => j.nodeId === 'stats')!
    expect(stats.contract.output.map((o) => o.path)).toEqual(['total'])
    expect(stats.note).toMatch(/no coding agent was started/)
    const dir = tempDir('ap-jobs-')
    try {
      const files = writeBuildJobs(jobs, dir)
      expect(files.every(existsSync)).toBe(true)
      expect(JSON.parse(readFileSync(files[0], 'utf8')).status).toBe('prepared')
    } finally {
      await removeDir(dir)
    }
  })
})
