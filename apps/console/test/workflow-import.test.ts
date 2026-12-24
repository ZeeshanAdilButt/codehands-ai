import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import { serverOptions } from '../../cli/src/server.ts'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, type ConsoleContext } from '../src/index.ts'

// The path from a workflow on the owner's computer to a paying client on the server: download it from the console,
// import it on a server started the way `ops api` and `ops worker` start, connect, test, go live, run.

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const PASS = 'a long test passphrase'
const T = 'acme'
const TOKEN = 'records-secret-token'
const prompt = 'Extract the fields of a {{docType}}.\n\nFields:\n{{fields}}\n\nDocument {{filename}}:\n<document>\n{{text}}\n</document>\n'
const workflow = `workflow: fee-reader
description: Reads the fee out of a document and stores it.
nodes:
  upload:
    use: triggers/document
  read:
    use: agents/extract-fields
    config: { model: fake-reader, docType: contract, tries: 1, fields: [{ name: fee, type: number }] }
    in: { text: { first: [$.trigger.note, $.trigger.filename] } }
  store:
    use: actions/store-record
    config: { connection: records }
    in: { filename: $.trigger.filename, doc: $.nodes.read }
edges:
  - upload -> read
  - read -> store
`

let local: ConsoleContext
let consoleApp: ReturnType<typeof createConsoleApp>
let server: Platform
let worker: Platform
let scratch: string
let token = ''
const seen: { url: string; authorization?: string }[] = []
const records = async (url: string, init?: any) => {
  seen.push({ url, authorization: new Headers(init?.headers).get('authorization') ?? undefined })
  const body = { id: 'rec-1', status: 'created' }
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

const onConsole = async (path: string) => {
  const res = await consoleApp.request(path, { headers: { authorization: `Bearer ${token}`, 'x-tenant-id': T } })
  return { status: res.status, body: (await res.json()) as any }
}
const onServer = async (method: string, path: string, body?: unknown, o: { tenant?: string; role?: string } = {}) => {
  const res = await createApp(server, { apiKey: 'k-test' }).request(path, {
    method,
    headers: { authorization: 'Bearer k-test', 'x-tenant-id': o.tenant ?? T, 'x-role': o.role ?? 'agency-owner', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any }
}

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'imp-'))
  local = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH } })
  consoleApp = createConsoleApp(local)
  await ensureFirstOwner(local, { email: 'owner@test.local', password: PASS })
  await local.p.accounts.createWorkspace({ id: T, name: 'Acme' }, 'test')
  token = (await local.p.accounts.login('owner@test.local', PASS)).token
  const dir = join(scratch, 'clients', T, 'fee-reader')
  mkdirSync(join(dir, 'prompts'), { recursive: true })
  writeFileSync(join(dir, 'workflow.yaml'), workflow)
  writeFileSync(join(dir, 'prompts', 'extract-fields.main.md'), prompt)

  const env = { JIFFY_VAULT_KEY: 'a server key that is long enough', AP_SECRETS_DIR: join(scratch, 'secrets') }
  const start = (database?: Platform['root']) =>
    createPlatform({ ...serverOptions(env), env, ...(database ? { database } : {}), consoleUrl: 'https://app.example.test', publicUrl: 'https://app.example.test', connectorFetch: records as any })
  server = await start()
  worker = await start(server.root)
  await server.services.admin.ensureTenant(T)
}, 120000)
afterAll(async () => {
  await worker?.close()
  await server?.close()
  await local?.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('a workflow from the owner computer to a client on the server', () => {
  let file: any
  it('is downloaded as one file with its prompts and no secret', async () => {
    const r = await onConsole('/api/clients/fee-reader/export')
    expect(r.status).toBe(200)
    file = r.body
    expect(file).toMatchObject({ format: 1, workflow: 'fee-reader', prompts: { 'extract-fields.main': prompt.trim() } })
    expect(Object.keys(file).sort()).toEqual(['format', 'models', 'prompts', 'workflow', 'yaml'])
  })

  it('has no box that nothing can run', () => {
    expect(local.p.registry.get('code/run-coding-job')).toBeUndefined()
    expect(server.registry.get('code/run-coding-job')).toBeUndefined()
  })

  it('is refused when it has its own data tables', async () => {
    const tables = join(scratch, 'clients', T, 'fee-reader', 'tables.yaml')
    writeFileSync(tables, 'tables: []\n')
    const r = await onConsole('/api/clients/fee-reader/export')
    rmSync(tables)
    expect(r.status).toBe(409)
    expect(r.body.error).toContain('data tables')
  })

  it('refuses a workflow with a box the server does not have, or a missing prompt, before writing anything', async () => {
    const send = (yaml: string, promptTexts = file.prompts) => onServer('POST', '/v1/workflows/fee-reader/bundles', { yaml, promptTexts })
    const unknown = await send(file.yaml.replace('actions/store-record', 'actions/own-box'))
    expect(unknown.status).toBe(409)
    expect(unknown.body.error).toContain('actions/own-box')
    const noText = await send(file.yaml, {})
    expect(noText.status).toBe(409)
    expect(noText.body.error).toContain('extract-fields.main')
    // a prompt the box's settings name, which is not the one its component lists
    const sorted = file.yaml.replace('  store:\n', '  sort:\n    use: routes/classify\n    config: { prompt: doc.sort, model: fake-fast, classes: [a, b] }\n    in: { subject: $.trigger.filename, body: $.trigger.filename }\n  store:\n').replace('  - upload -> read\n', '  - upload -> sort\n  - sort.a -> read\n')
    const unnamed = await send(sorted)
    expect(unnamed.status, JSON.stringify(unnamed.body)).toBe(409)
    expect(unnamed.body.error).toContain('doc.sort')
    expect(await server.services.prompts.versions(T, 'extract-fields.main')).toEqual([])
    expect(await server.services.deployments.list(T, 'fee-reader')).toEqual([])
  })

  it('arrives as a draft, is connected, tested and made live, and a run works on the worker', async () => {
    const imported = await onServer('POST', '/v1/workflows/fee-reader/bundles', { yaml: file.yaml, promptTexts: file.prompts, models: file.models }, { role: 'agency-builder' })
    expect(imported.body).toMatchObject({ id: expect.any(String) })
    expect(imported.status).toBe(201)
    const bundleId = imported.body.id

    for (const env of ['live', 'staging']) {
      const saved = await onServer('PUT', '/v1/connections/records/setup', { env, kind: 'rest', values: { baseUrl: 'https://records.example.test', authType: 'bearer' }, secret: { token: TOKEN }, readOnly: false })
      expect(saved.status).toBe(200)
    }
    expect((await onServer('POST', '/v1/connections/records/test', { env: 'live' })).body.ok).toBe(true)

    const input = { filename: 'lease.txt', contentType: 'text/plain', ref: `${T}/lease.txt`, note: 'fee: 100' }
    const added = await onServer('POST', '/v1/workflows/fee-reader/tests', { name: 'a lease', input, expected: { nodes: { read: { missingCount: 0 } } } })
    expect(added.status, JSON.stringify(added.body)).toBe(201)
    const scored = await onServer('POST', `/v1/workflows/fee-reader/bundles/${bundleId}/score`, {})
    expect(scored.status, JSON.stringify(scored.body)).toBe(200)
    expect((await server.services.deployments.get(T, bundleId))!.testScore).toBe(1)

    const live = await onServer('POST', '/v1/workflows/fee-reader/labels', { label: 'live', bundleId })
    expect(live.status, JSON.stringify(live.body)).toBe(200)

    seen.length = 0
    const run = await onServer('POST', '/v1/workflows/fee-reader/runs', { input })
    expect(run.status).toBe(202)
    await worker.worker.drain()
    const done = await onServer('GET', `/v1/runs/${run.body.runId}`)
    expect(JSON.stringify(done.body)).toContain('rec-1')
    expect(seen.at(-1)).toEqual({ url: 'https://records.example.test/records', authorization: `Bearer ${TOKEN}` })
    expect(JSON.stringify(done.body)).not.toContain(TOKEN)
  })

  it('does not replace a prompt changed on the server unless told to', async () => {
    await server.services.prompts.addVersion(T, 'extract-fields.main', `${prompt}Be careful.\n`, { by: 'owner', label: 'draft' })
    const send = (extra: object) => onServer('POST', '/v1/workflows/fee-reader/bundles', { yaml: file.yaml, promptTexts: file.prompts, ...extra })
    const refused = await send({})
    expect(refused.status).toBe(409)
    expect(refused.body.promptConflicts).toEqual(['extract-fields.main'])
    expect((await send({ replacePrompts: true })).status).toBe(201)
  })

  it('brings a model the named one falls back to', async () => {
    await local.p.services.admin.upsertModel(T, { name: 'fake-spare', provider: 'fake' })
    await local.p.services.admin.upsertModel(T, { name: 'fake-reader', provider: 'fake', fallback: 'fake-spare' })
    const exported = (await onConsole('/api/clients/fee-reader/export')).body
    expect(exported.models.map((m: any) => m.name).sort()).toEqual(['fake-reader', 'fake-spare'])
    await server.services.admin.ensureTenant('third')
    const r = await onServer('POST', '/v1/workflows/fee-reader/bundles', { yaml: exported.yaml, promptTexts: exported.prompts, models: exported.models }, { tenant: 'third' })
    expect(r.body.modelsAdded.sort()).toEqual(['fake-reader', 'fake-spare'])
  })

  it('leaves model entries to the owner, and keeps workspaces apart', async () => {
    const model = { name: 'fake-reader', provider: 'fake' }
    const send = (role: string) => onServer('POST', '/v1/workflows/fee-reader/bundles', { yaml: file.yaml, promptTexts: file.prompts, models: [model] }, { role, tenant: 'other' })
    await server.services.admin.ensureTenant('other')
    expect((await server.services.admin.models('other')).map((m) => m.name)).not.toContain('fake-reader')
    expect((await send('agency-builder')).body).toMatchObject({ modelsMissing: ['fake-reader'], modelsAdded: [] })
    expect((await send('agency-owner')).body).toMatchObject({ modelsAdded: ['fake-reader'], modelsMissing: [] })
    expect((await send('client-admin')).status).toBe(403)
  })
})
