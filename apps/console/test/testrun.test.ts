import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { ScriptedProvider } from '@ap/ai-providers'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, type ConsoleContext } from '../src/index.ts'
import { describeOutcome } from '../src/outcome.ts'

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const PASS = 'a long test passphrase'
const T = 'acme-orders'
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let token = ''

const KNOWN = Object.fromEntries(['trigger', 'inputs', 'systems', 'decisions', 'review', 'outputs', 'failures'].map((t) => [t, { status: 'known', note: 'taken from the blueprint' }]))
const REPLY = { say: 'I started from the order intake blueprint.', spec_patch: {}, checklist: KNOWN, questions: [], ready: true }

const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-tenant-id': T }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const folder = (name: string) => join(scratch, 'clients', T, name)

/** Starts a run, lets the worker finish it, and reads what it did. */
async function testRun(workflow: string, b: Record<string, unknown>) {
  const r = await call('POST', `/api/workflows/${workflow}/test-run`, b)
  if (r.status !== 202) return { r, outcome: undefined as any }
  await c.p.worker.drain()
  return { r, outcome: (await call('GET', `/api/runs/${r.body.runId}/outcome`)).body }
}

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'tr-'))
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH }, extraProviders: [new ScriptedProvider([REPLY])] })
  app = createConsoleApp(c)
  await ensureFirstOwner(c, { email: 'owner@test.local', password: PASS })
  await c.p.accounts.createWorkspace({ id: T, name: 'Acme Orders' }, 'test')
  token = (await c.p.accounts.login('owner@test.local', PASS)).token
  const first = await call('POST', '/api/interviews', { client: 'Acme Orders', provider: 'scripted', text: 'Orders come in by email and we put them in our ERP.', blueprint: 'order-intake' })
  expect(first.status).toBe(200)
  const gen = await call('POST', `/api/interviews/${first.body.interview.id}/generate`)
  expect(gen.status).toBe(200)
}, 120000)
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('the generator brings the blueprint samples along', () => {
  it('copies the blueprint cases and every fixture into the client folder, with paths that resolve there', () => {
    const dir = folder('acme-orders')
    const bpCases = readFileSync(join(repoRoot, 'blueprints', 'order-intake', 'tests', 'cases.yaml'), 'utf8').replace(/\r\n/g, '\n')
    expect(readFileSync(join(dir, 'tests', 'cases.yaml'), 'utf8').replace(/\r\n/g, '\n')).toBe(bpCases)
    expect(readdirSync(join(dir, 'fixtures')).sort()).toEqual(readdirSync(join(repoRoot, 'blueprints', 'order-intake', 'fixtures')).sort())
    const cases = (parseYaml(bpCases) as any).cases
    expect(cases).toHaveLength(10)
    for (const k of cases) expect(existsSync(join(dir, Object.values(k.start)[0] as string))).toBe(true)
    expect(JSON.parse(readFileSync(join(dir, 'blueprint.json'), 'utf8')).name).toBe('order-intake')
  })

  it('keeps a cases file the owner edited when the files are generated again', async () => {
    const dir = folder('acme-orders')
    const f = join(dir, 'tests', 'cases.yaml')
    const mine = readFileSync(f, 'utf8') + '\n# my own note\n'
    writeFileSync(f, mine)
    const id = (await call('GET', '/api/interviews')).body[0].id
    const again = await call('POST', `/api/interviews/${id}/generate`)
    expect(again.body.report.kept).toContain('tests/cases.yaml')
    expect(readFileSync(f, 'utf8')).toBe(mine)
    writeFileSync(f, mine.replace('\n# my own note\n', ''))
  })
})

describe('samples and Run a test on the workflow', () => {
  it('lists the blueprint samples for the workflow, saying what each is expected to do', async () => {
    const r = (await call('GET', '/api/workflows/order-intake/samples')).body
    expect(r.source).toBe('folder')
    expect(r.blueprint).toBe('order-intake')
    expect(r.canAddSamples).toBe(false)
    expect(r.samples).toHaveLength(10)
    expect(r.samples[0].label).toMatch(/Blueprint sample: clean order/)
    expect(r.samples.find((s: any) => /unknown product goes/.test(s.label)).expectedStatus).toBe('waiting')
  })

  it('a case with the answer of a person in it is compared up to that person', async () => {
    const { r } = await testRun('support-ticket-triage', { sample: 'case:3' })
    expect(r.body.sample).toMatchObject({ label: expect.stringContaining('senior support fixes the reply'), expectedStatus: 'waiting' })
    expect((await call('GET', `/api/runs/${r.body.runId}/outcome?sample=case:3`)).body).toMatchObject({ kind: 'waiting', untilPerson: true, problems: [] })
  })

  it('deploys a draft when there is none, says so, and a clean order finishes with a path, outputs, cost and a link', async () => {
    expect(Object.keys((await call('GET', '/v1/workflows/order-intake')).body?.labels ?? {})).not.toContain('draft')
    const { r, outcome } = await testRun('order-intake', { sample: 'case:0' })
    expect(r.status).toBe(202)
    expect(r.body.deployedNow).toBe(true)
    expect(r.body.label).toBe('draft')
    expect(outcome.kind).toBe('finished')
    expect(outcome.headline).toBe('Finished')
    expect(outcome.path.map((p: any) => p.id)).toEqual(['email', 'kind', 'text', 'read', 'verify', 'safe', 'numbered', 'seen', 'create'])
    expect(outcome.path.every((p: any) => p.state === 'ok')).toBe(true)
    expect(outcome.outputs.rows.length).toBeGreaterThan(0)
    expect(JSON.stringify(outcome)).not.toMatch(/\[object|undefined/)
    expect(outcome.costUsd).toBeGreaterThan(0)
    expect(outcome.durationMs).not.toBeNull()
    expect(outcome.runId).toBe(r.body.runId)
    // the same run opens in the Runs screen
    expect((await call('GET', `/v1/runs/${outcome.runId}`)).status).toBe(200)
  })

  it('runs again on the draft that is there, without deploying another', async () => {
    const { r, outcome } = await testRun('order-intake', { sample: 'case:0' })
    expect(r.body.deployedNow).toBe(false)
    expect(outcome.kind).toBe('finished')
  })

  it('says why nothing was done when the email has no attachment, and reads one that was picked on screen', async () => {
    const mail = { messageId: 'typed-order', from: 'Pat Lee <pat@northwind.example>', subject: 'Purchase order PO-1042', body: 'PO-1042\n10 x BOLT-M8', attachments: [] }
    const typed = await testRun('order-intake', { input: mail })
    expect(typed.outcome.kind).toBe('finished')
    expect(typed.outcome.note).toMatch(/had nothing to do, because the input has no attachment/)
    const text = 'PURCHASE ORDER PO-1042\nCustomer: Northwind Traders\nDate: 2026-11-02\nItem: BOLT-M8 | Hex bolt M8 | qty 200 | price 0.12\n'
    const picked = { filename: 'po-1042.txt', contentType: 'text/plain', encoding: 'base64', data: Buffer.from(text).toString('base64') }
    const attached = await testRun('order-intake', { input: { ...mail, messageId: 'attached-order', attachments: [picked] } })
    expect(attached.outcome.note).toBeUndefined()
    const read = (await call('GET', `/v1/runs/${attached.outcome.runId}`)).body.nodes.find((n: any) => n.nodeId === 'text')
    expect(JSON.stringify(read.output)).toContain('BOLT-M8')
  })

  it('compares completed tests using only the recorded paths and full outputs, with no extra model calls', async () => {
    const input = { messageId: 'comparison-test', from: 'owner@example.test', subject: 'Do you stock M10 bolts?', body: 'Can you send a price list?', attachments: [] }
    const first = await testRun('order-intake', { input })
    const second = await testRun('order-intake', { input })
    const other = await testRun('order-intake', { input: { ...input, messageId: 'different-input' } })
    const runsBefore = await c.p.services.runs.list(T)
    const callsBefore = c.p.fake.calls.length
    const compare = (id: string) => call('GET', `/api/runs/${id}/outcome?compare=previous`)
    expect(first.outcome.kind).toBe('finished')
    expect((await compare(first.outcome.runId)).body.comparison).toBeUndefined()
    expect((await compare(other.outcome.runId)).body.comparison).toBeUndefined()
    const latest = (await compare(second.outcome.runId)).body
    expect(latest.comparison).toEqual({ runId: first.outcome.runId, match: true })
    // Even a nested change that the summary table would abbreviate must be picked up.
    await c.p.root.forTenant(T).query('update node_runs set output = $1::jsonb where run_id = $2 and node_id = $3', ['{"nested":{"changed":true}}', first.outcome.runId, 'kind'])
    expect((await compare(second.outcome.runId)).body.comparison.match).toBe(false)
    expect(c.p.fake.calls.length).toBe(callsBefore)
    expect(await c.p.services.runs.list(T)).toEqual(runsBefore)
  })

  it('repeat score: scores this test and the earlier ones with the same input box by box, from the records only', async () => {
    const { outcome } = await testRun('order-intake', { sample: 'case:0' })
    const count = async () => (await c.p.root.forTenant(T).query('select count(*)::int as n from runs'))[0].n
    const before = await count()
    const s = (await call('GET', `/api/runs/${outcome.runId}/repeat-score`)).body
    // it never starts a run
    expect(await count()).toBe(before)
    // this run and the two earlier tests of the clean order
    expect(s).toMatchObject({ enough: true, runs: 3, done: 3, pending: [], end: { same: 3 }, path: { same: 3 }, steady: true })
    expect(s.runIds.at(-1)).toBe(outcome.runId)
    // the stand-in ERP gives each order a new number: the only difference, traced to it and expected
    expect(s.boxes.filter((b: any) => b.variants > 1).map((b: any) => [b.id, b.cause, b.differs])).toEqual([['create', 'outside', ['orderId']]])
    expect(s.headline).toBe('All 3 runs ended the same way and took the same path. The only differences came from outside systems that answer differently each time (Create the order), which is expected.')
    // fewer runs when asked
    expect((await call('GET', `/api/runs/${outcome.runId}/repeat-score?last=2`)).body.runs).toBe(2)
  })

  it('repeat score: a test with no earlier one of the same input says to run it again', async () => {
    const list = (await call('GET', '/api/workflows/order-intake/samples')).body.samples
    const id = list.find((x: any) => /unknown product goes/.test(x.label)).id
    const { outcome } = await testRun('order-intake', { sample: id })
    const s = (await call('GET', `/api/runs/${outcome.runId}/repeat-score`)).body
    expect(s).toMatchObject({ enough: false, runs: 1 })
    expect(s.headline).toMatch(/Run it again/)
    expect((await call('GET', '/api/runs/run_nope1234/repeat-score')).status).toBe(404)
  })

  it('the unknown product waits for a person, and says where and what it asks', async () => {
    const list = (await call('GET', '/api/workflows/order-intake/samples')).body.samples
    const id = list.find((s: any) => /unknown product goes/.test(s.label)).id
    const { outcome } = await testRun('order-intake', { sample: id })
    expect(outcome.kind).toBe('waiting')
    expect(outcome.headline).toMatch(/Waiting for a person at "Order desk/)
    expect(outcome.waiting[0].question.length).toBeGreaterThan(5)
    expect(outcome.detail).toMatch(/Review/)
    expect(outcome.path.at(-1)).toMatchObject({ id: 'desk', state: 'waiting' })
    expect((await call('GET', '/v1/reviews')).body.some((x: any) => x.runId === outcome.runId)).toBe(true)
  })

  it('every sample ends in what its case expected', async () => {
    const list = (await call('GET', '/api/workflows/order-intake/samples')).body.samples as any[]
    for (const s of list.filter((x) => x.expectedStatus)) {
      const { outcome } = await testRun('order-intake', { sample: s.id })
      // a case with answers ends after them; the sample alone stops at the first review
      if (s.label.includes('rejects')) expect(outcome.kind).toBe('waiting')
      else expect(outcome.kind, s.label).toBe(s.expectedStatus)
    }
  }, 120000)

  it('refuses in plain words when the input does not fit the trigger (validation)', async () => {
    const { outcome } = await testRun('order-intake', { input: { subject: 'no sender and no body' } })
    expect(outcome.kind).toBe('refused')
    expect(outcome.refusal).toBe('validation')
    expect(outcome.headline).toMatch(/did not fit/)
    expect(outcome.detail).toMatch(/Pick another sample/)
  })

  it('refuses when the run budget is used up', async () => {
    await c.p.services.budgets.set(T, 'run', { maxCostUsd: 0.5, maxSteps: 2, maxSeconds: 300 })
    const { outcome } = await testRun('order-intake', { sample: 'case:0' })
    await c.p.services.budgets.set(T, 'run', { maxCostUsd: 0.5, maxSteps: 400, maxSeconds: 300 })
    expect(outcome.kind).toBe('refused')
    expect(outcome.refusal).toBe('budget')
    expect(outcome.headline).toMatch(/budget/)
  })

  it('refuses a deployment that does not exist, and a sample that is gone', async () => {
    const a = await call('POST', '/api/workflows/order-intake/test-run', { sample: 'case:0', label: 'live' })
    expect(a.status).toBe(409)
    expect(a.body.refusal).toBe('not-deployed')
    expect(a.body.error).toMatch(/no live deployment/)
    const b = await call('POST', '/api/workflows/order-intake/test-run', { sample: 'case:99' })
    expect(b.status).toBe(404)
    expect(b.body.refusal).toBe('no-sample')
  })

  it('never calls a real system: a staging connection that is not a stand-in stops the test before it starts', async () => {
    const conns = await c.p.services.connections.list(T)
    const erp = conns.find((x: any) => x.name === 'erp' && x.env === 'staging')!
    await c.p.services.connections.upsert(T, { ...erp, kind: 'postgres', settings: {} } as any)
    const r = await call('POST', '/api/workflows/order-intake/test-run', { sample: 'case:0' })
    await c.p.services.connections.upsert(T, erp as any)
    expect(r.status).toBe(409)
    expect(r.body.refusal).toBe('real-system')
    expect(r.body.error).toMatch(/does not call a real system unless you say so/)
    expect(r.body.systems).toEqual(['erp'])
  })

  it('runs against the test system when the owner says so, and never takes that as leave to touch live', async () => {
    const conns = await c.p.services.connections.list(T)
    const staging = conns.find((x: any) => x.name === 'erp' && x.env === 'staging')!
    const live = conns.find((x: any) => x.name === 'erp' && x.env === 'live')!
    const real = (x: any) => c.p.services.connections.upsert(T, { ...x, kind: 'postgres', settings: {} } as any)

    await real(staging)
    const draft = await call('POST', '/api/workflows/order-intake/test-run', { sample: 'case:0', allowStaging: true })
    await c.p.services.connections.upsert(T, staging as any)
    expect(draft.status).toBe(202)
    await c.p.worker.drain()

    const bundleId = (await c.p.services.deployments.labels(T, 'order-intake')).draft.bundleId
    await c.p.services.deployments.setLabel(T, 'order-intake', 'live', bundleId, { by: 'test' })
    const runs = async () => (await call('GET', '/v1/runs?limit=500')).body.length
    const before = await runs()
    await real(live)
    const onLive = await call('POST', '/api/workflows/order-intake/test-run', { sample: 'case:0', label: 'live', allowStaging: true })
    await c.p.services.connections.upsert(T, live as any)
    expect(onLive.status).toBe(409)
    expect(onLive.body.refusal).toBe('real-system')
    expect(onLive.body.error).toMatch(/never calls a real system/)
    expect(await runs()).toBe(before)
  })

  it('runs the demo blueprint workflow too, on any label, with no client folder', async () => {
    const demo = async (path: string, body?: unknown) => {
      const res = await app.request(path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-tenant-id': c.tenant }, body: body === undefined ? undefined : JSON.stringify(body) })
      return { status: res.status, body: await res.json() }
    }
    const info = (await demo('/api/workflows/order-intake/samples')).body
    expect(info.source).toBe('blueprint')
    expect(info.samples.length).toBe(10)
    expect(info.labels).toContain('live')
    const r = await demo('/api/workflows/order-intake/test-run', { sample: 'case:0', label: 'live' })
    expect(r.status).toBe(202)
    expect(r.body.deployedNow).toBe(false)
    await c.p.worker.drain()
    expect((await demo(`/api/runs/${r.body.runId}/outcome`)).body.kind).toBe('finished')
    const d = await demo('/api/workflows/order-intake/test-run', { sample: 'case:0' })
    expect(d.body.deployedNow).toBe(true)
    await c.p.worker.drain()
    expect((await demo(`/api/runs/${d.body.runId}/outcome`)).body.kind).toBe('finished')
  })
})

describe('add the blueprint samples to a folder that has none', () => {
  const emptied = () => {
    const dir = folder('acme-orders')
    writeFileSync(join(dir, 'tests', 'cases.yaml'), 'workflow: order-intake\ncases: []\n')
    rmSync(join(dir, 'fixtures'), { recursive: true, force: true })
    return dir
  }

  it('shows the folder as having no sample, then adds 10 cases and 9 fixtures', async () => {
    const dir = emptied()
    const before = (await call('GET', '/api/workflows/order-intake/samples')).body
    expect(before.samples).toEqual([])
    expect(before.canAddSamples).toBe(true)
    const noRun = await call('POST', '/api/workflows/order-intake/test-run', {})
    expect(noRun.status).toBe(409)
    expect(noRun.body.refusal).toBe('no-sample')
    expect(noRun.body.error).toMatch(/Add the blueprint's sample cases/)

    const r = await call('POST', '/api/clients/acme-orders/add-samples')
    expect(r.status).toBe(200)
    expect(r.body.added).toHaveLength(10)
    expect(r.body.fixtures).toHaveLength(9)
    expect(readdirSync(join(dir, 'fixtures'), { recursive: true }).filter((f) => String(f).endsWith('.json'))).toHaveLength(9)
    const after = (await call('GET', '/api/workflows/order-intake/samples')).body
    expect(after.samples).toHaveLength(10)
    expect(after.canAddSamples).toBe(false)
    expect((await testRun('order-intake', { sample: 'case:0' })).outcome.kind).toBe('finished')
  })

  it('is idempotent: a second press changes nothing', async () => {
    const f = join(folder('acme-orders'), 'tests', 'cases.yaml')
    const text = readFileSync(f, 'utf8')
    const r = await call('POST', '/api/clients/acme-orders/add-samples')
    expect(r.body.added).toEqual([])
    expect(readFileSync(f, 'utf8')).toBe(text)
  })

  it('never overwrites cases the owner wrote: they stay first and unchanged', async () => {
    const dir = emptied()
    const mine = { name: 'my own case', input: { note: '<note>' }, expect: 'something' }
    writeFileSync(join(dir, 'tests', 'cases.yaml'), `workflow: order-intake\ncases:\n  - name: my own case\n    input: { note: "<note>" }\n    expect: something\n`)
    const r = await call('POST', '/api/clients/acme-orders/add-samples')
    expect(r.body.added).toHaveLength(10)
    const cases = (parseYaml(readFileSync(join(dir, 'tests', 'cases.yaml'), 'utf8')) as any).cases
    expect(cases[0]).toEqual(mine)
    expect(cases).toHaveLength(11)
  })

  it('does not add anything when the folder already has a usable case', async () => {
    const dir = folder('acme-orders')
    writeFileSync(join(dir, 'tests', 'cases.yaml'), `workflow: order-intake\ncases:\n  - name: mine\n    input: { messageId: "<a@b>", from: "a@b.c", subject: "s", body: "b" }\n    expect: finishes\n`)
    const r = await call('POST', '/api/clients/acme-orders/add-samples')
    expect(r.body.added).toEqual([])
    expect(r.body.note).toMatch(/already has sample cases/)
  })

  it('says plainly when the folder did not start from a blueprint', async () => {
    const dir = folder('acme-orders')
    const bp = join(dir, 'blueprint.json')
    const text = readFileSync(bp, 'utf8')
    rmSync(bp)
    const r = await call('POST', '/api/clients/acme-orders/add-samples')
    writeFileSync(bp, text)
    expect(r.status).toBe(409)
    expect(r.body.error).toMatch(/did not start from a blueprint/)
  })
})

describe('what a run did, in plain words', () => {
  const ir = { nodes: { a: { label: 'Read the order' }, b: { label: 'Create the order' } } }
  const view = (o: any) => ({ run: { id: 'r1', status: 'finished', createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z', finishedAt: '2026-01-01T00:00:02Z', costUsd: 0.01, ...o.run }, nodes: o.nodes ?? [], reviews: o.reviews ?? [], events: o.events ?? [] })

  it('finished', () => {
    const o = describeOutcome(view({ nodes: [{ nodeId: 'a', status: 'finished', startedAt: '1' }, { nodeId: 'b', status: 'finished', startedAt: '2', output: { orderId: 'SO-1', lines: [1, 2], total: { amount: 5 } } }] }), ir)
    expect(o).toMatchObject({ kind: 'finished', headline: 'Finished', durationMs: 2000, costUsd: 0.01 })
    expect(o.outputs).toEqual({ box: 'Create the order', rows: [{ name: 'orderId', value: 'SO-1' }, { name: 'lines', value: '2 items' }, { name: 'total.amount', value: '5' }] })
  })
  it('waiting names the box and the question', () => {
    const o = describeOutcome(view({ run: { status: 'waiting', finishedAt: null }, nodes: [{ nodeId: 'a', status: 'finished', startedAt: '1' }, { nodeId: 'b', status: 'running', startedAt: '2' }], reviews: [{ id: 'v1', nodeId: 'b', status: 'asked', question: 'Is this order fine?' }] }), ir)
    expect(o.kind).toBe('waiting')
    expect(o.headline).toBe('Waiting for a person at "Create the order"')
    expect(o.detail).toMatch(/Is this order fine\? Answer it in Review/)
    expect(o.path[1].state).toBe('waiting')
  })
  it('failed names the box and the cause', () => {
    const o = describeOutcome(view({ run: { status: 'failed', error: 'the ERP said no' }, nodes: [{ nodeId: 'a', status: 'finished', startedAt: '1' }, { nodeId: 'b', status: 'failed', startedAt: '2', error: 'the ERP said no' }], events: [{ type: 'run.failed', data: { error: 'the ERP said no', code: 'fatal' } }] }), ir)
    expect(o).toMatchObject({ kind: 'failed', headline: 'Failed at the step "Create the order"', cause: 'the ERP said no', failedBox: { id: 'b', label: 'Create the order' } })
    expect(o.detail).toMatch(/Open the run/)
  })
  it.each([
    ['budget_exceeded', 'run budget of 0.5 dollars', 'budget'],
    ['input_invalid', 'box "start": input is not valid', 'validation'],
    ['policy_blocked', 'blocked by a rule', 'policy'],
    ['fatal', 'no connection "erp" for environment "staging"', 'connection'],
    ['fatal', 'connection "erp": secret "ERP_TOKEN" is not set in the vault', 'connection'],
    ['fatal', 'no deployment for workflow "x" on label "draft"', 'deployment'],
  ])('refused (%s): %s', (code, error, refusal) => {
    const o = describeOutcome(view({ run: { status: 'failed', error }, events: [{ type: 'run.failed', data: { error, code } }] }), ir)
    expect(o.kind).toBe('refused')
    expect(o.refusal).toBe(refusal)
    expect(o.headline).toMatch(/^Refused: /)
  })
  it('still running and cancelled are not mistaken for results', () => {
    expect(describeOutcome(view({ run: { status: 'queued', finishedAt: null } }), ir).kind).toBe('running')
    expect(describeOutcome(view({ run: { status: 'cancelled' } }), ir).kind).toBe('cancelled')
  })
})

describe('a process built from scratch with no real example', () => {
  it('offers the made up sample, labelled as made up, and a test run on it ends in a plain result', async () => {
    const { generateClientFiles, writeClientFiles, ProcessSpecSchema } = await import('@ap/builder')
    const spec = ProcessSpecSchema.parse({
      name: 'scratch-mail',
      trigger: { kind: 'email', description: 'A customer writes in', use: 'triggers/email' },
      steps: [{ id: 'text', label: 'Get the text', kind: 'code', use: 'code/attachment-text', inputs: { ref: 'no-such-file', filename: 'a.txt', contentType: 'text/plain' } }],
      edges: ['start -> text'],
    })
    const g = generateClientFiles(spec, c.catalog(T))
    writeClientFiles(join(scratch, 'clients', T), 'scratch-mail', g.files)
    const info = (await call('GET', '/api/workflows/scratch-mail/samples')).body
    expect(info.samples).toHaveLength(1)
    expect(info.samples[0].label).toBe('Made up sample (not a real example)')
    expect(info.samples[0].madeUp).toBe(true)
    expect(info.canAddSamples).toBe(false)
    const { r, outcome } = await testRun('scratch-mail', { sample: info.samples[0].id })
    expect(r.body.deployedNow).toBe(true)
    // the box reads a file that is not there: the result names the box and the cause
    expect(outcome.kind).toBe('failed')
    expect(outcome.headline).toBe('Failed at the step "Get the text"')
    expect(outcome.failedBox).toEqual({ id: 'text', label: 'Get the text' })
    expect(outcome.cause.length).toBeGreaterThan(3)
    expect(outcome.path.at(-1)).toMatchObject({ id: 'text', state: 'failed' })
  })

  it('says why a draft cannot be made when the workflow does not compile', async () => {
    const { generateClientFiles, writeClientFiles, ProcessSpecSchema } = await import('@ap/builder')
    const spec = ProcessSpecSchema.parse({ name: 'broken-flow', trigger: { kind: 'email', use: 'triggers/email' }, steps: [{ id: 'text', label: 'Get the text', kind: 'code', use: 'code/attachment-text' }], edges: ['start -> text'] })
    writeClientFiles(join(scratch, 'clients', T), 'broken-flow', generateClientFiles(spec, c.catalog(T)).files)
    const r = await call('POST', '/api/workflows/broken-flow/test-run', {})
    expect(r.status).toBe(409)
    expect(r.body.refusal).toBe('cannot-deploy')
    expect(r.body.error).toMatch(/could not deploy a draft first.*does not compile/)
  })

  it('the interview prompt asks for one real example and says it can be skipped', async () => {
    const { SYSTEM_PROMPT } = await import('@ap/builder')
    expect(SYSTEM_PROMPT).toMatch(/ONE real example of what comes in \(topic example\)/)
    expect(SYSTEM_PROMPT).toMatch(/skip it with one tap/)
  })
})
