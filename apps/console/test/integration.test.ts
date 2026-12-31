import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@ap/ai-providers'
import { ROUTES } from '@ap/control-api'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, type ConsoleContext } from '../src/index.ts'

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const PASS = 'a long test passphrase'
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let scripted: ScriptedProvider
const tokens: Record<string, string> = {}

const KNOWN = Object.fromEntries(['trigger', 'inputs', 'systems', 'decisions', 'review', 'outputs', 'failures'].map((t) => [t, { status: 'known', note: 'taken from the blueprint' }]))
const REPLY = { say: 'I started from the support blueprint. It fits what you described.', spec_patch: {}, checklist: KNOWN, questions: [], ready: true }

const call = async (who: string, method: string, path: string, body?: unknown, tenant = 'acme-support') => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens[who]}`, 'x-tenant-id': tenant }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'ci-'))
  scripted = new ScriptedProvider([REPLY])
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH }, extraProviders: [scripted] })
  app = createConsoleApp(c)
  const first = await ensureFirstOwner(c, { email: 'owner@test.local', password: PASS })
  expect(first.created).toBe(true)
  expect((await ensureFirstOwner(c)).created).toBe(false)
  const acc = c.p.accounts
  await acc.createWorkspace({ id: 'acme-support', name: 'Acme Support' }, 'test')
  await acc.createUser({ email: 'builder@test.local', password: PASS, role: 'agency-builder' })
  await acc.createUser({ email: 'client@test.local', password: PASS, role: 'client-admin', tenantId: 'acme-support' })
  await acc.createUser({ email: 'staff@test.local', password: PASS, role: 'client-staff', tenantId: 'acme-support' })
  for (const [k, e] of Object.entries({ owner: 'owner@test.local', builder: 'builder@test.local', client: 'client@test.local', staff: 'staff@test.local' })) tokens[k] = (await acc.login(e, PASS)).token
}, 60000)
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('console routes and roles', () => {
  it('every route of the console app has a permission entry', () => {
    const missing = app.routes.filter((r) => r.method !== 'ALL' && /^\/(v1|api)\//.test(r.path) && !ROUTES[`${r.method} ${r.path}`]).map((r) => `${r.method} ${r.path}`)
    expect(missing).toEqual([])
  })

  it('serves the sign-in answers next to the built web app (a catch-all route must not hide the real one)', async () => {
    const dir = join(scratch, 'dist')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>x</title>')
    const withStatic = createConsoleApp(c, { staticDir: dir })
    const r = await withStatic.request('/v1/auth/status')
    expect(r.status).toBe(200)
    expect((await r.json()).needsSetup).toBe(false)
    expect((await withStatic.request('/v1/runs', { headers: { 'x-tenant-id': 'acme-support' } })).status).toBe(401)
    expect((await withStatic.request('/some/page')).status).toBe(200)
  })

  it('refuses everything without a sign-in', async () => {
    const r = await app.request('/api/interviews', { headers: { 'x-tenant-id': 'acme-support' } })
    expect(r.status).toBe(401)
  })

  it('keeps the builder for the agency: clients and staff get 403 on every builder route', async () => {
    for (const who of ['client', 'staff']) {
      expect((await call(who, 'GET', '/api/interviews')).status, who).toBe(403)
      expect((await call(who, 'POST', '/api/interviews', { client: 'x', provider: 'scripted', text: 'hi' })).status, who).toBe(403)
      expect((await call(who, 'GET', '/api/clients')).status, who).toBe(403)
      expect((await call(who, 'GET', '/api/ai')).status, who).toBe(403)
      expect((await call(who, 'GET', '/v1/blueprints')).status, who).toBe(403)
      expect((await call(who, 'GET', '/v1/connector-library')).status, who).toBe(403)
    }
    expect((await call('client', 'GET', '/api/about')).body.workspace).toBe('Acme Support')
    expect((await call('client', 'GET', '/v1/client/overview')).status).toBe(200)
  })

  it('lets a builder use Ask AI but only the owner change the AI key', async () => {
    expect((await call('builder', 'GET', '/api/ai')).status).toBe(200)
    expect((await call('builder', 'PUT', '/api/ai/settings', { anthropicApiKey: 'sk-x' })).status).toBe(403)
    expect((await call('owner', 'PUT', '/api/ai/settings', { anthropicApiKey: null })).status).toBe(200)
  })
})

describe('Ask AI from a blueprint, with connectors and documents, in a client workspace', () => {
  it('starts from the closest blueprint, tells the model about connectors and documents, generates, deploys and runs a sample', async () => {
    const lib = (await call('owner', 'GET', '/v1/connector-library')).body
    expect(lib.connectors.map((k: any) => k.kind)).toEqual(expect.arrayContaining(['gmail', 'smtp', 'hubspot', 'odoo', 'business-central', 'rest', 'sql-postgres']))
    expect(lib.documents.map((d: any) => d.kind)).toContain('pdf')
    const found = (await call('owner', 'GET', '/v1/blueprints?q=' + encodeURIComponent('answer our support emails with suggested replies'))).body
    expect(found[0].name).toBe('support-ticket-triage')

    const first = await call('owner', 'POST', '/api/interviews', { client: 'Acme Support', provider: 'scripted', text: 'We answer support emails and want suggested replies.' })
    expect(first.status).toBe(200)
    expect(first.body.interview.blueprint.name).toBe('support-ticket-triage')
    expect(first.body.interview.tenant).toBe('acme-support')
    expect(first.body.graph.nodes.map((n: any) => n.id)).toEqual(expect.arrayContaining(['ticket', 'triage', 'find', 'draft']))
    const prompt = scripted.calls[0].prompt
    expect(prompt).toMatch(/STARTING POINT: this interview started from the blueprint/)
    // an example that runs is fitted to the owner; a step of the model's own often needs code, and then nothing runs
    expect(prompt).toMatch(/keep its boxes and arrows/)
    expect(prompt).not.toMatch(/add boxes the blueprint lacks/)
    expect(prompt).toMatch(/CONNECTOR LIBRARY/)
    expect(prompt).toMatch(/hubspot/)
    expect(prompt).toMatch(/DOCUMENTS the process can take in/)
    expect(first.body.can.ok).toBe(true)

    // the demo workspace does not see this interview
    expect((await call('owner', 'GET', '/api/interviews', undefined, 'demo-shop')).body).toEqual([])
    expect((await call('owner', 'GET', `/api/interviews/${first.body.interview.id}`, undefined, 'demo-shop')).status).toBe(404)

    const id = first.body.interview.id
    const gen = await call('owner', 'POST', `/api/interviews/${id}/generate`)
    expect(gen.status).toBe(200)
    expect(gen.body.report.dir).toBe('clients/acme-support/acme-support')
    expect(gen.body.check.ok).toBe(true)
    expect(gen.body.check.needsCode).toEqual([])

    const dep = await call('owner', 'POST', '/api/clients/acme-support/deploy')
    expect(dep.status).toBe(201)
    expect(dep.body.sampleSystems).toEqual(['helpdesk'])
    const samples = (await call('owner', 'GET', '/api/clients/acme-support/samples')).body
    expect(samples[0].label).toMatch(/Blueprint sample/)
    const run = await call('owner', 'POST', '/api/clients/acme-support/run', { input: samples[0].input })
    expect(run.status).toBe(202)
    await c.p.worker.drain()
    const view = (await call('owner', 'GET', `/v1/runs/${run.body.runId}`)).body
    expect([view.run.status, view.run.error]).toEqual(['finished', null])

    // a run of the draft is a test: the client does not see it
    expect(JSON.stringify((await call('client', 'GET', '/v1/client/runs')).body)).not.toContain(run.body.runId)
    expect((await call('client', 'GET', `/v1/client/runs/${run.body.runId}`)).status).toBe(404)

    // once live, the client sees the run in their own view, without code or prompts, and the agency sees the cost
    const draft = (await c.p.services.deployments.labels('acme-support', view.run.workflow)).draft!
    await c.p.services.deployments.promote('acme-support', view.run.workflow, draft.bundleId, 'live')
    const real = await c.p.services.ingress.api('acme-support', view.run.workflow, view.run.input)
    await c.p.worker.drain()
    const runs = (await call('client', 'GET', '/v1/client/runs')).body
    expect(JSON.stringify(runs)).toContain(real.runId)
    expect((await call('client', 'GET', `/v1/client/runs/${real.runId}`)).status).toBe(200)
    expect((await call('client', 'GET', `/v1/runs/${real.runId}`)).status).toBe(403)
    expect((await call('owner', 'GET', '/v1/cost/dashboard')).status).toBe(200)
  }, 120000)

  it('tests a connection and says plainly when its secret is not set', async () => {
    expect((await call('owner', 'PUT', '/v1/connections/hubspot-crm', { kind: 'hubspot', settings: {}, readOnly: false, secretRef: 'AP_CONNECTION_HUBSPOT_TEST' })).status).toBe(200)
    const r = await call('owner', 'POST', '/v1/connections/hubspot-crm/test', {})
    expect(r.body.ok).toBe(false)
    expect(r.body.detail).toMatch(/AP_CONNECTION_HUBSPOT_TEST/)
    // the practice table of articles, as a workspace has it that ran the example before there were knowledge bases
    await c.p.services.connections.upsert('acme-support', { name: 'knowledge', env: 'live', kind: 'pglite', settings: { instance: 'acme-support:knowledge' }, readOnly: true, rateLimitPerMin: 600 })
    const sample = await call('owner', 'POST', '/v1/connections/knowledge/test', { env: 'live' })
    expect(sample.body.ok).toBe(true)
    expect((await call('client', 'POST', '/v1/connections/knowledge/test', {})).status).toBe(403)
  })

  it('writes a second conversation with the same name to a folder of its own', async () => {
    const start = async () => (await call('owner', 'POST', '/api/interviews', { client: 'Twin Support', provider: 'scripted', text: 'We answer support emails and want suggested replies.' })).body.interview.id
    // both begin before either has written, so neither sees the name of the other
    const [one, two] = [await start(), await start()]
    const write = async (id: string) => (await call('owner', 'POST', `/api/interviews/${id}/generate`)).body.report.dir
    expect([await write(one), await write(two)]).toEqual(['clients/acme-support/twin-support', 'clients/acme-support/twin-support-2'])
    expect((await call('owner', 'GET', `/api/interviews/${two}`)).body.interview.client).toBe('twin-support-2')
    // writing again stays in the folder that each of them has
    expect([await write(one), await write(two)]).toEqual(['clients/acme-support/twin-support', 'clients/acme-support/twin-support-2'])
  })
})

describe('what one workspace can reach', () => {
  const stored = async () => Promise.all((await c.p.documents.list('')).map(async (k) => ({ key: k, text: Buffer.from((await c.p.documents.get(k))!.data).toString('utf8') })))

  it('a sample case cannot read a file outside its own folder', async () => {
    const dir = join(scratch, 'clients', 'acme-support', 'probe')
    mkdirSync(join(dir, 'tests'), { recursive: true })
    writeFileSync(join(dir, 'workflow.yaml'), 'workflow: probe\nversion: 1\nnodes:\n  start: { use: triggers/manual }\nedges: []\n')
    const outside = join(scratch, 'private')
    mkdirSync(outside)
    writeFileSync(join(outside, 'marker.txt'), 'marker-of-another-owner')
    writeFileSync(join(dir, 'own.txt'), 'the folder own text')
    // a link inside the folder that leads out of it
    symlinkSync(outside, join(dir, 'link'), 'junction')
    for (const [name, $file] of [['up', '../../../private/marker.txt'], ['linked', 'link/marker.txt'], ['mine', 'own.txt']]) {
      expect((await call('builder', 'POST', '/api/clients/probe/cases', { name, input: { doc: { $file } } })).status).toBeLessThan(300)
    }
    const r = await call('builder', 'GET', '/api/clients/probe/samples')
    expect(r.status).toBe(200)
    expect(r.body.map((x: any) => x.label)).toEqual(['Test case: mine'])
    const all = (await stored()).map((d) => d.text).join('\n')
    expect(all).toContain('the folder own text')
    expect(all).not.toContain('marker-of-another-owner')
  })

  it('a build of another workspace is not found by a path in the id', async () => {
    const builds = join(c.projectData, 'tenants', 'other-ws', 'builds')
    mkdirSync(builds, { recursive: true })
    writeFileSync(join(builds, 'bld_other.json'), JSON.stringify({ id: 'bld_other', client: 'theirs', status: 'ready' }))
    mkdirSync(join(c.projectData, 'tenants', 'acme-support', 'builds'), { recursive: true })
    const r = await call('builder', 'GET', `/api/builds/${encodeURIComponent('../../other-ws/builds/bld_other')}`)
    expect(r.status).toBe(404)
  })

  it('progress of another workspace\'s interview says nothing, and a bad id is not found', async () => {
    await c.p.accounts.createWorkspace({ id: 'second-ws', name: 'Second' }, 'test')
    const list = (await call('builder', 'GET', '/api/interviews')).body
    const id = (list.interviews ?? list)[0].id
    expect((await call('builder', 'GET', `/api/interviews/${id}/progress`)).body.provider).toBe('scripted')
    expect((await call('builder', 'GET', `/api/interviews/${id}/progress`, undefined, 'second-ws')).body).toEqual({ busy: false, events: [], elapsedMs: 0 })
    expect((await call('builder', 'GET', '/api/interviews/bad.id')).status).toBe(404)
  })

  it('an attachment\'s name cannot place the file outside the workspace', async () => {
    const r = await call('owner', 'POST', '/api/clients/acme-support/run', { input: { from: 'a@example.com', subject: 's', body: 'b', attachments: [{ filename: '../../../../other-ws/stolen.txt', contentType: 'text/plain', data: 'sent' }] } })
    expect(r.status).toBe(202)
    const keys = (await c.p.documents.list('')).filter((k) => k.includes('stolen'))
    expect(keys).toEqual([expect.stringMatching(/^acme-support\/console\/[0-9a-f]{12}\/stolen\.txt$/)])
    expect(existsSync(join(c.projectData, 'other-ws'))).toBe(false)
  })
})

