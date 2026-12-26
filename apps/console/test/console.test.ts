import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@ap/ai-providers'
import { privateValues } from '@ap/ports'
import { COMPONENT_TS, SCRIPT_REPLIES } from '../../../packages/builder/test/fixture.ts'
import { createConsoleApp, createConsoleContext, type ConsoleContext } from '../src/index.ts'

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const fakeCli = join(repoRoot, 'packages', 'ai-providers', 'test', 'fake-cli.mjs')
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let scripted: ScriptedProvider

let token = ''
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': 'demo-shop', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const GET = (p: string) => call('GET', p)
const POST = (p: string, b: unknown = {}) => call('POST', p, b)
const PUT = (p: string, b: unknown = {}) => call('PUT', p, b)

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'ct-'))
  scripted = new ScriptedProvider([...SCRIPT_REPLIES, { files: [{ path: 'components/code/summarise-order/component.ts', content: COMPONENT_TS }], notes: 'Wrote the summary component.' }])
  c = await createConsoleContext({
    repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true,
    env: { PATH: process.env.PATH, FAKE_MODE: 'claude' },
    extraProviders: [scripted],
    claude: { command: process.execPath, prefixArgs: [fakeCli], passEnv: [/^FAKE_/] },
    codex: { command: 'definitely-not-installed-xyz' },
    // a saved key is checked against the models list: never against the real service from a test
    modelFetch: async () => Response.json({ data: [] }),
  })
  app = createConsoleApp(c)
  // real sign-in: an owner made the way the first start makes one
  await c.p.accounts.createUser({ email: 'owner@test.local', password: 'a long test passphrase', role: 'agency-owner' })
  token = (await c.p.accounts.login('owner@test.local', 'a long test passphrase')).token
}, 60000)
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('console API', () => {
  it('refuses other hosts and other sites', async () => {
    const r1 = await app.request('/healthz', { headers: { host: 'evil.example' } })
    expect(r1.status).toBe(403)
    const r2 = await app.request('/api/ai/last', { method: 'PUT', headers: { host: '127.0.0.1:8788', origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{"provider":"claude-cli"}' })
    expect(r2.status).toBe(403)
    // "null" is what a sandboxed frame or a file sends: refused like any other site, not a crash
    for (const origin of ['null', 'not a url']) {
      const r3 = await app.request('/api/ai/last', { method: 'PUT', headers: { host: '127.0.0.1:8788', origin, 'content-type': 'application/json' }, body: '{"provider":"claude-cli"}' })
      expect([origin, r3.status]).toEqual([origin, 403])
    }
    const ok = await app.request('/healthz', { headers: { host: '127.0.0.1:8788' } })
    expect([ok.status, await ok.text()]).toEqual([200, '{"ok":true}'])
  })

  it('shows readiness of each "Ask with" choice and remembers the last pick', async () => {
    const r = (await GET('/api/ai')).body
    const by = Object.fromEntries(r.providers.map((p: any) => [p.id, p]))
    expect(by['claude-cli'].ready).toBe(true)
    expect(by['codex-cli'].ready).toBe(false)
    expect(by['codex-cli'].detail).toMatch(/not found/)
    expect(by.anthropic.ready).toBe(false)
    expect(by.scripted.label).toMatch(/testing only/)
    await call('PUT', '/api/ai/last', { provider: 'scripted' })
    expect((await GET('/api/ai')).body.pick).toBe('scripted')
  })

  it('keeps an API key outside the browser', async () => {
    const r = (await call('PUT', '/api/ai/settings', { anthropicApiKey: 'sk-ant-secret-wxyz' })).body
    expect(JSON.stringify(r)).not.toContain('secret')
    expect(r.settings.anthropicKey).toEqual({ source: 'settings', hint: '...wxyz' })
    for (const f of ['settings.json', 'ai-keys.enc.json']) expect(readFileSync(join(scratch, 'data', f), 'utf8'), f).not.toContain('sk-ant-secret')
    await call('PUT', '/api/ai/settings', { anthropicApiKey: null })
    expect((await GET('/api/ai')).body.settings.anthropicKey).toBeNull()
  })

  it('runs a whole interview, generates the client folder, builds the missing box, deploys and runs it in the demo engine', async () => {
    // 1. start the interview; the workflow forms on the canvas from the first answer
    const first = await POST('/api/interviews', { client: 'Demo Orders', provider: 'scripted', blueprint: 'none', text: 'Orders come in by email and we put them into our ERP.' })
    expect(first.status).toBe(200)
    const id = first.body.interview.id
    expect(first.body.graph.nodes.map((n: any) => n.id)).toEqual(['start', 'kind'])
    expect(first.body.interview.questions).toHaveLength(2)
    expect((await POST(`/api/interviews/${id}/generate`)).status).toBe(200) // trigger and a step exist, gaps are noted, not blocking

    // 2. answers (one skipped), then the rest; it can be stopped and resumed from disk
    const second = await POST(`/api/interviews/${id}/turn`, { provider: 'scripted', answers: [{ questionId: 'q1', text: 'An ERP we read, and write orders to' }, { questionId: 'q2', text: 'Safe when all products exist and the total is under 10000' }] })
    expect(second.body.graph.nodes.length).toBeGreaterThan(8)
    const resumed = (await GET(`/api/interviews/${id}`)).body
    expect(resumed.interview.questions.map((q: any) => q.status)).toEqual(['answered', 'answered', 'open'])
    const third = await POST(`/api/interviews/${id}/turn`, { provider: 'scripted', answers: [{ questionId: 'q3', text: 'Stop and retry' }] })
    expect(third.body.interview.phase).toBe('review')
    expect(third.body.can).toMatchObject({ ok: true, gaps: [] })
    expect((await GET('/api/interviews')).body[0]).toMatchObject({ id, known: 9, topics: 10 })

    // 3. generate: files in clients/<name>, compiler check in plain words
    const gen = await POST(`/api/interviews/${id}/generate`)
    expect(gen.status).toBe(200)
    expect(gen.body.report.dir).toBe('clients/demo-shop/demo-orders')
    expect(gen.body.check.ok).toBe(true)
    expect(gen.body.check.needsCode.map((n: any) => n.nodeId)).toEqual(['summary'])
    expect(existsSync(join(scratch, 'clients', 'demo-shop', 'demo-orders', 'workflow.yaml'))).toBe(true)
    const client = (await GET('/api/clients/demo-orders')).body
    expect(client.graph.nodes.find((n: any) => n.id === 'summary').needsCode).toBe(true)
    expect(client.connections.map((x: any) => [x.name, x.connected])).toEqual([['erp', true], ['erp-api', true]])
    expect((await GET('/api/clients/demo-orders/file?path=../../secret')).status).toBe(403)
    expect((await GET('/api/clients/demo-orders/file?path=workflow.yaml')).body.content).toContain('workflow: order-intake-demo')

    // 4. deploying is refused while a box needs code
    const early = await POST('/api/clients/demo-orders/deploy')
    expect(early.status).toBe(409)
    expect(early.body.error).toMatch(/Summarise the order/)

    // 5. build it with the provider, accept, deploy, run
    const b = await POST('/api/clients/demo-orders/builds', { provider: 'scripted', boxes: 'all' })
    expect(b.status).toBe(202)
    await c.buildsFor('demo-shop').idle()
    const rec = (await GET(`/api/builds/${b.body.id}`)).body
    expect(rec.status).toBe('review')
    expect(rec.checks.find((x: any) => x.name === 'Type check').status).toBe('pass')
    const acc = await POST(`/api/builds/${b.body.id}/accept`)
    expect(acc.body.check.needsCode).toEqual([])
    // the rebuild check: spec.json makes the same files again, and accepting the Build does not change what Generate makes
    expect((await GET('/api/clients/demo-orders/rebuild-check')).body).toMatchObject({ ok: true, specEdited: false, differs: [] })
    const again = await POST(`/api/interviews/${id}/generate`)
    expect(again.body.report.written).toEqual([])
    expect((await GET('/api/clients/demo-orders/rebuild-check')).body).toMatchObject({ ok: true, differs: [] })
    // nothing changed since that Generate; the built box is locked for the builder until the owner unlocks it
    expect((await GET(`/api/interviews/${id}/changes`)).body).toMatchObject({ generatedBefore: true, changes: [], files: [], rebuild: [] })
    expect((await GET(`/api/interviews/${id}`)).body).toMatchObject({ built: ['summary'], locked: ['summary'] })
    expect((await PUT(`/api/interviews/${id}/lock`, { box: 'summary', locked: false })).body.locked).toEqual([])
    expect((await PUT(`/api/interviews/${id}/lock`, { box: 'summary', locked: true })).body.locked).toEqual(['summary'])
    expect((await PUT(`/api/interviews/${id}/lock`, { box: 'nope', locked: true })).status).toBe(400)
    const dep = await POST('/api/clients/demo-orders/deploy')
    expect(dep.status).toBe(201)
    expect(dep.body.promptsSeeded).toContain('demo-orders.read-order.main')

    const samples = (await GET('/api/clients/demo-orders/samples')).body
    expect(samples[0].label).toMatch(/Synthetic email/)
    const run = await POST('/api/clients/demo-orders/run', { input: samples[0].input })
    expect(run.status).toBe(202)
    await c.p.worker.drain()
    const detail = (await GET(`/v1/runs/${run.body.runId}`)).body
    expect([detail.run.status, detail.run.error, detail.nodes.filter((n: any) => n.status !== 'ok').map((n: any) => [n.nodeId, n.error])]).toEqual(['finished', null, []])
    const summary = detail.nodes.find((n: any) => n.nodeId === 'summary')
    expect(summary.status).toBe('ok')
    expect(summary.output.summary).toMatch(/line\(s\), total/)
    // the summary box's real input and answer become a test case of that box; a library box keeps none
    expect((await GET(`/api/runs/${run.body.runId}/case-boxes`)).body).toEqual({ client: 'demo-orders', boxes: ['summary'] })
    const saved = await POST(`/api/runs/${run.body.runId}/boxes/summary/case`, { name: 'first real order' })
    expect(saved.status).toBe(201)
    expect(saved.body).toMatchObject({ added: true, name: 'first real order', file: 'clients/demo-shop/demo-orders/components/code/summarise-order/tests/recorded.yaml' })
    expect(saved.body.checks.find((l: any) => l.name === 'summary: real case "first real order"')).toMatchObject({ status: 'pass' })
    expect((await POST(`/api/runs/${run.body.runId}/boxes/summary/case`, {})).body).toMatchObject({ added: false, existing: 'first real order' })
    expect((await POST(`/api/runs/${run.body.runId}/boxes/start/case`, {})).status).toBe(409)
    const boxRun = (await POST('/api/clients/demo-orders/boxes/summary/cases/run')).body
    expect(boxRun).toMatchObject({ box: 'summary', real: 1 })
    expect(boxRun.checks.filter((l: any) => l.status === 'fail')).toEqual([])
    // a run that holds hidden values writes them into a file of the project only after an explicit yes
    const recorded = join(scratch, 'clients', 'demo-shop', 'demo-orders', 'components', 'code', 'summarise-order', 'tests', 'recorded.yaml')
    const db = c.p.root.forTenant('demo-shop')
    const [row] = await db.query(`select visit, input from node_runs where run_id = $1 and node_id = 'summary'`, [run.body.runId])
    const shown = JSON.stringify({ ...row!.input, contact: '[REDACTED_EMAIL]' })
    const scope = ['demo-shop', run.body.runId, 'summary', String(row!.visit), 'input']
    await db.query(`update node_runs set input = $2::jsonb, private_input = $3 where run_id = $1 and node_id = 'summary'`,
      [run.body.runId, shown, privateValues(scope, { ...row!.input, contact: 'kim@private.example' }, shown, c.p.engineDeps.executionKey)])
    const ask = await POST(`/api/runs/${run.body.runId}/boxes/summary/case`, { name: 'with an address' })
    expect([ask.status, ask.body.hiddenValues]).toEqual([409, true])
    expect(ask.body.error).toMatch(/committed with the project/)
    expect(readFileSync(recorded, 'utf8')).not.toContain('kim@private.example')
    expect((await POST(`/api/runs/${run.body.runId}/boxes/summary/case`, { name: 'with an address', keepHiddenValues: true })).status).toBe(201)
    expect(readFileSync(recorded, 'utf8')).toContain('kim@private.example')
    expect((await GET('/api/workflows/order-intake-demo/graph?label=draft')).body.check.needsCode).toEqual([])
    // a sample whose attachment names a made-up reference is refused before the run, in words that say what to change
    const madeUp = await POST('/api/clients/demo-orders/run', { input: { ...samples[0].input, attachments: [{ filename: 'INV-1.pdf', contentType: 'application/pdf', ref: 'sample-ref-1' }] } })
    expect(madeUp.status).toBe(400)
    expect(madeUp.body.error).toMatch(/"INV-1.pdf" in this sample points at "sample-ref-1", which is not a stored file/)
  }, 180000)

  it('sends compile errors back to the builder as the next turn', async () => {
    const calls = scripted.calls.length
    const gen = (await GET('/api/clients')).body.find((x: any) => x.name === 'demo-orders')
    expect(gen.ok).toBe(true)
    expect(gen.built).toBeGreaterThan(0) // an accepted build is counted, for the first-run checklist on Home
    const ivId = (await GET('/api/interviews')).body[0].id
    expect((await POST(`/api/interviews/${ivId}/fix`, { provider: 'scripted' })).status).toBe(409) // nothing to fix
    expect(scripted.calls.length).toBe(calls)
  })

  it('keeps accepted code frozen: Generate asks before it changes the contract of a built box', async () => {
    const ivId = (await GET('/api/interviews')).body[0].id
    const dir = join(scratch, 'clients', 'demo-shop', 'demo-orders')
    // Build accept recorded the accepted contract, cases and code
    const frozen = JSON.parse(readFileSync(join(dir, '.jiffy', 'frozen.json'), 'utf8'))
    expect(Object.keys(frozen.components['code/summarise-order'].files).sort()).toEqual(['components/code/summarise-order/component.ts', 'components/code/summarise-order/contract.ts', 'components/code/summarise-order/tests/cases.yaml'])
    expect((await GET('/api/clients/demo-orders/rebuild-check')).body.frozenDrift).toEqual([])
    // the owner unlocked the box and its outputs changed
    const s = c.interviews.get(ivId)!
    const steps = s.spec.steps.map((x: any) => (x.id === 'summary' ? { ...x, outputFields: [...(x.outputFields ?? []), { name: 'currency', type: 'string' }] } : x))
    c.interviews.save({ ...s, spec: { ...s.spec, steps } })
    const pend = (await GET(`/api/interviews/${ivId}/changes`)).body
    expect(pend.rebuild).toEqual([{ id: 'summary', label: 'Summarise the order', use: 'code/summarise-order', files: ['components/code/summarise-order/contract.ts'] }])
    // Generate refuses without the owner's yes, and writes nothing
    const contract = join(dir, 'components', 'code', 'summarise-order', 'contract.ts')
    const before = readFileSync(contract, 'utf8')
    const no = await POST(`/api/interviews/${ivId}/generate`)
    expect(no.status).toBe(409)
    expect(no.body.error).toMatch(/would change the contract of built code: Summarise the order/)
    expect(no.body.frozen.map((f: any) => f.id)).toEqual(['summary'])
    expect(readFileSync(contract, 'utf8')).toBe(before)
    // with it, the contract is written and the box is marked to be built again
    const yes = await POST(`/api/interviews/${ivId}/generate`, { rebuild: ['summary'] })
    expect(yes.status).toBe(200)
    expect(yes.body.rebuild).toEqual([{ id: 'summary', label: 'Summarise the order' }])
    expect(readFileSync(contract, 'utf8')).toContain('currency')
    expect((await GET(`/api/interviews/${ivId}`)).body).toMatchObject({ built: ['summary'], stale: ['summary'] })
    expect((await GET(`/api/interviews/${ivId}/changes`)).body).toMatchObject({ rebuild: [], stale: ['summary'] })
    // code changed outside the console is reported by the rebuild check
    const code = join(dir, 'components', 'code', 'summarise-order', 'component.ts')
    writeFileSync(join(dir, '.jiffy', 'frozen.json'), JSON.stringify({ ...frozen, stale: {} }))
    writeFileSync(code, readFileSync(code, 'utf8') + '// changed by hand' + String.fromCharCode(10))
    const drift = (await GET('/api/clients/demo-orders/rebuild-check')).body.frozenDrift
    expect(drift).toEqual([{ use: 'code/summarise-order', files: [{ path: 'components/code/summarise-order/component.ts', was: 'changed' }, { path: 'components/code/summarise-order/contract.ts', was: 'changed' }] }])
  })

  it('says plainly when a provider fails', async () => {
    const r = await POST('/api/interviews', { client: 'X Corp', provider: 'codex-cli', text: 'hello' })
    expect(r.status).toBe(502)
    expect(r.body.error).toMatch(/codex program was not found/)
  })

  it('saves no interview when the first turn fails, so trying again does not pile up empty ones', async () => {
    const before = (await GET('/api/interviews')).body.length
    const start = () => POST('/api/interviews', { id: 'iv-retry001', client: 'X Corp', provider: 'codex-cli', text: 'Orders arrive by email.' })
    for (const r of [await start(), await start()]) {
      expect(r.status).toBe(502)
      expect(r.body.interview).toBeUndefined()
    }
    expect((await GET('/api/interviews')).body.length).toBe(before)
    expect((await GET('/api/interviews/iv-retry001')).status).toBe(404)
  })
})
