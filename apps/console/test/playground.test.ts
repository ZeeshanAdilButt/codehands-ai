import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, type ConsoleContext } from '../src/index.ts'

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const T = 'acme-support'
const PASS = 'a long test passphrase'
const WF = '/api/workflows/support-ticket-triage/playground'
const TEXT = 'Sort this ticket.\n{{subject}}\n{{body}}'
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let token = ''

const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-tenant-id': T }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, body: (await res.json()) as any }
}
const start = async () => {
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), env: { PATH: process.env.PATH } })
  app = createConsoleApp(c)
}
const tried = async (b: Record<string, unknown>) => {
  const r = await call('POST', `${WF}/run`, b)
  expect(r.body).toMatchObject({ runId: expect.any(String) })
  await c.p.worker.drain()
  return (await call('GET', `/v1/runs/${r.body.runId}`)).body
}
const versions = async () => (await call('GET', '/v1/prompts/triage-ticket.main')).body.versions as { version: number; text: string }[]

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'pg-'))
  await start()
  await ensureFirstOwner(c, { email: 'owner@test.local', password: PASS })
  await c.p.accounts.createWorkspace({ id: T, name: 'Acme Support' }, 'test')
  token = (await c.p.accounts.login('owner@test.local', PASS)).token
}, 120000)
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

describe('the Playground', () => {
  let first: string

  it('opens the file of a sample from its run', async () => {
    const at = '/api/workflows/nordline-intake/playground'
    const { samples } = (await call('GET', at)).body
    const r = await call('POST', `${at}/run`, { sample: samples.find((s: any) => s.label.includes('a scan without any text')).id })
    expect(r.status).toBe(202)
    const [file] = (await call('GET', `/v1/runs/${r.body.runId}`)).body.run.input.attachments
    const open = (ref: string) => app.request(`/v1/runs/${r.body.runId}/document?ref=${encodeURIComponent(ref)}`, { headers: { authorization: `Bearer ${token}`, 'x-tenant-id': T } })
    const res = await open(file.ref)
    expect([res.status, res.headers.get('content-type')]).toEqual([200, 'application/pdf'])
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString()).toBe('%PDF-')
    // a file of a sample that this run was not given stays closed
    expect((await open(file.ref.replace(file.filename, 'nordic-pl-3342.pdf'))).status).toBe(404)
    await c.p.worker.drain()
  })

  it('runs a sample of a workflow that was never deployed, on a draft it makes', async () => {
    expect((await call('GET', WF)).body).toMatchObject({ version: null, run: null })
    // opening it makes the first draft, once, so its prompts are there before anything ran
    const made = await call('POST', `${WF}/draft`)
    expect(made.status).toBe(201)
    expect(await call('POST', `${WF}/draft`)).toEqual({ status: 200, body: { bundleId: made.body.bundleId } })
    const opened = (await call('GET', WF)).body
    expect(opened).toMatchObject({ version: made.body.bundleId, run: null })
    expect(opened.flow.map((s: any) => s.id)).toEqual(expect.arrayContaining(['ticket', 'triage', 'draft']))
    // a connection that a step names and nobody set up is said before a run stops there
    expect(opened.missing).toEqual([])
    const conns = c.p.root.forTenant(T)
    await conns.query("update connections set name = name || '-away'")
    expect((await call('GET', WF)).body.missing).toContain('helpdesk')
    await conns.query("update connections set name = replace(name, '-away', '')")
    const v = await tried({})
    expect(v.run).toMatchObject({ status: 'finished', mode: 'test' })
    first = v.run.id
    const setup = (await call('GET', `${WF}?run=${first}`)).body
    expect(setup.steps.map((s: any) => s.id)).toEqual(['triage', 'draft'])
  }, 60000)

  it('runs with a changed prompt and model, and leaves no version behind', async () => {
    const before = await versions()
    const v = await tried({ run: first, prompts: { 'triage-ticket.main': TEXT }, models: { triage: 'fake-reader' } })
    expect(v.run).toMatchObject({ parentRunId: first })
    // the stand-in reads less from this short prompt: the changed text was really used
    const read = (x: any) => x.nodes.find((n: any) => n.nodeId === 'triage').output
    expect(read(v)).not.toEqual(read((await call('GET', `/v1/runs/${first}`)).body))
    expect(v.nodes.find((n: any) => n.nodeId === 'triage').model).toBe('fake-reader')
    expect(await versions()).toEqual(before)
    const [latest] = (await call('GET', `${WF}/tries`)).body
    expect(latest).toMatchObject({ id: v.run.id, prompts: ['triage-ticket.main'], models: { triage: 'fake-reader' }, input: false })
  }, 60000)

  it('refuses a prompt, a step or a model the version does not have, and a hidden value typed as text', async () => {
    expect((await call('POST', `${WF}/run`, { run: first, prompts: { 'another.main': 'x' } })).status).toBe(400)
    expect((await call('POST', `${WF}/run`, { run: first, models: { nowhere: 'fake-fast' } })).status).toBe(400)
    expect((await call('POST', `${WF}/run`, { run: first, models: { triage: 'no-such-model' } })).status).toBe(400)
    expect((await call('POST', `${WF}/run`, { run: first, prompts: { 'triage-ticket.main': 'to [REDACTED_EMAIL]' } })).status).toBe(400)
  })

  it('keeps a change as a prompt version and a new draft, and leaves live alone', async () => {
    const { version } = (await call('GET', `${WF}?run=${first}`)).body
    const kept = await call('POST', `${WF}/keep`, { bundleId: version, prompts: { 'triage-ticket.main': TEXT }, models: { triage: 'fake-reader' } })
    expect(kept.status).toBe(201)
    const labels = (await call('GET', '/v1/workflows/support-ticket-triage/deployments')).body.labels
    expect(labels.draft.bundleId).toBe(kept.body.bundleId)
    expect(labels.live).toBeUndefined()
    expect((await versions()).filter((v) => v.text === TEXT)).toHaveLength(1)
    const now = (await call('GET', `${WF}?version=${kept.body.bundleId}`)).body.steps.find((s: any) => s.id === 'triage')
    expect(now).toMatchObject({ model: 'fake-reader', prompts: [{ key: 'triage-ticket.main', text: TEXT }] })
    expect((await call('POST', `${WF}/keep`, { bundleId: version })).status).toBe(400)
  })

  it('still runs after a restart, when the stand-in systems of the blueprint are gone', async () => {
    await c.close()
    await start()
    expect((await tried({ run: first })).run.status).toBe('finished')
  }, 120000)
})
