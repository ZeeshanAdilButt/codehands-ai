import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@ap/ai-providers'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, type ConsoleContext } from '../src/index.ts'

/** A client folder made from the order intake blueprint (scripted model), deployed again and again while its prompts change on screen and on disk. */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const PASS = 'a long test passphrase'
const T = 'acme-orders'
const KEY = 'read-order.main'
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
const promptFile = () => join(scratch, 'clients', T, 'acme-orders', 'prompts', `${KEY}.md`)
const readPrompt = () => readFileSync(promptFile(), 'utf8').replace(/\r\n/g, '\n').trim()
const writePrompt = (text: string) => writeFileSync(promptFile(), `${text}\n`)
const deploy = (b?: unknown) => call('POST', '/api/clients/acme-orders/deploy', b)
const versions = async (): Promise<{ version: number; text: string; labels: string[]; note: string | null }[]> => (await call('GET', `/v1/prompts/${KEY}`)).body.versions
const draft = async () => (await versions()).find((v) => v.labels.includes('draft'))!
const editOnScreen = (text: string) => call('POST', `/v1/prompts/${KEY}/versions`, { text, note: 'edited in the console' })
/** The prompt text the given deployment froze: what a run of it would really use. */
const pinned = async (bundleId: string) => {
  const b = await c.p.services.deployments.get(T, bundleId)
  const all = await c.p.services.prompts.versions(T, KEY)
  return all.find((v) => v.id === b!.tuning.prompts[KEY])!.text
}
const bundles = async () => (await c.p.services.deployments.list(T, 'order-intake')).length

let original = ''

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'pd-'))
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH }, extraProviders: [new ScriptedProvider([REPLY])] })
  app = createConsoleApp(c)
  await ensureFirstOwner(c, { email: 'owner@test.local', password: PASS })
  await c.p.accounts.createWorkspace({ id: T, name: 'Acme Orders' }, 'test')
  token = (await c.p.accounts.login('owner@test.local', PASS)).token
  const first = await call('POST', '/api/interviews', { client: 'Acme Orders', provider: 'scripted', text: 'Orders come in by email and we put them in our ERP.', blueprint: 'order-intake' })
  await call('POST', `/api/interviews/${first.body.interview.id}/generate`)
  original = readPrompt()
  expect((await deploy()).status).toBe(201)
}, 120000)
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('Deploy as draft and a prompt edited on screen', () => {
  it('keeps the screen edit when the file did not change', async () => {
    expect((await editOnScreen('Screen edit one')).status).toBe(201)
    const before = (await versions()).length
    const r = await deploy()
    expect(r.status).toBe(201)
    expect(r.body.promptsSeeded).not.toContain(KEY)
    expect(r.body.promptsKept).toEqual([KEY])
    expect(await versions()).toHaveLength(before)
    expect(await pinned(r.body.bundleId)).toBe('Screen edit one')
  })

  it('stops and shows both texts when the file changed too, and writes nothing', async () => {
    writePrompt('File change one')
    const [count, deployed] = [(await versions()).length, await bundles()]
    const r = await deploy()
    expect(r.status).toBe(409)
    expect(r.body.error).toContain(KEY)
    expect(r.body.promptConflicts).toEqual([expect.objectContaining({ key: KEY, screenText: 'Screen edit one', fileText: 'File change one', version: (await draft()).version })])
    expect(await versions()).toHaveLength(count)
    expect(await bundles()).toBe(deployed)
  })

  it('keeps the screen text when the owner chooses it, and does not ask about the same file again', async () => {
    const conflict = (await deploy()).body.promptConflicts[0]
    const r = await deploy({ promptChoices: { [KEY]: { take: 'screen', seen: conflict.id } } })
    expect(r.status).toBe(201)
    expect(r.body.promptsKept).toEqual([KEY])
    expect(await pinned(r.body.bundleId)).toBe('Screen edit one')
    expect((await draft()).text).toBe('Screen edit one')
    // the file text stays in the history, so it can still be used, and the newest version is still the screen text
    expect((await versions()).map((v) => v.text).slice(0, 2)).toEqual(['Screen edit one', 'File change one'])
    const again = await deploy()
    expect(again.status).toBe(201)
    expect(await pinned(again.body.bundleId)).toBe('Screen edit one')
  })

  it('asks again when the screen text moved after the conflict was shown', async () => {
    writePrompt('File change two')
    const seen = (await deploy()).body.promptConflicts[0].id
    await editOnScreen('Screen edit two')
    const r = await deploy({ promptChoices: { [KEY]: { take: 'file', seen } } })
    expect(r.status).toBe(409)
    expect(r.body.promptConflicts[0]).toMatchObject({ screenText: 'Screen edit two', fileText: 'File change two' })
    expect((await draft()).text).toBe('Screen edit two')
  })

  it('takes the file text when the owner chooses it', async () => {
    const conflict = (await deploy()).body.promptConflicts[0]
    const r = await deploy({ promptChoices: { [KEY]: { take: 'file', seen: conflict.id } } })
    expect(r.status).toBe(201)
    expect(r.body.promptsSeeded).toEqual([KEY])
    expect(await pinned(r.body.bundleId)).toBe('File change two')
  })

  it('takes a changed file without asking when nobody edited the prompt on screen', async () => {
    const before = (await draft()).version
    writePrompt('File change three')
    const r = await deploy()
    expect(r.status).toBe(201)
    // said, so a text that is replaced is never lost without a word
    expect(r.body.promptsReplaced).toEqual([{ key: KEY, version: before }])
    expect(r.body.promptsSeeded).toEqual([KEY])
    expect(await pinned(r.body.bundleId)).toBe('File change three')
  })

  it('deploys an older version the owner went back to', async () => {
    const v1 = (await versions()).find((v) => v.version === 1)!
    expect(v1.text).toBe(original)
    await call('POST', `/v1/prompts/${KEY}/versions`, { text: v1.text, note: 'back to version 1' })
    const r = await deploy()
    expect(r.status).toBe(201)
    expect(await pinned(r.body.bundleId)).toBe(original)
  })

  it('does not ask after a screen edit was copied into the file and the screen changed again', async () => {
    await editOnScreen('Copied into the file')
    writePrompt('Copied into the file')
    expect((await deploy()).status).toBe(201)
    await editOnScreen('Screen edit three')
    const r = await deploy()
    expect(r.status).toBe(201)
    expect(r.body.promptsKept).toEqual([KEY])
    expect(await pinned(r.body.bundleId)).toBe('Screen edit three')
  })

  it('keeps one current text per customer, added to the prompt of that customer only', async () => {
    const customer = encodeURIComponent('Nord Foods / EU')
    expect((await call('PUT', `/v1/prompts/${KEY}/layers/${customer}`, { text: 'Quantities are in boxes.' })).status).toBe(200)
    expect((await call('PUT', `/v1/prompts/${KEY}/layers/${customer}`, { text: 'Quantities are in pallets.' })).status).toBe(200)
    const layers = (await call('GET', `/v1/prompts/${KEY}`)).body.layers.filter((l: any) => l.active)
    expect(layers).toEqual([expect.objectContaining({ customer: 'Nord Foods / EU', text: 'Quantities are in pallets.' })])
    const resolve = (who?: string) => c.p.services.prompts.resolve({ tenantId: T, key: KEY, vars: {}, customer: who, workflow: 'order-intake', nodeId: 'read' })
    expect((await resolve('Nord Foods / EU')).template).toContain('Quantities are in pallets.')
    expect((await resolve('someone else')).template).not.toContain('Quantities are in pallets.')
  })

  it('a test run that finds no draft says where to choose', async () => {
    writePrompt('File change four')
    await c.p.root.forTenant(T).query(`delete from bundle_labels where workflow = 'order-intake' and label = 'draft'`)
    const r = await call('POST', '/api/workflows/order-intake/test-run', {})
    expect(r.status).toBe(409)
    expect(r.body.error).toContain('Deploy as draft')
    expect(r.body.refusal).toBe('cannot-deploy')
  })
})
