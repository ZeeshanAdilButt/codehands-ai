import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { exportWorkflow } from '@ap/control-api'
import { packageHash } from '@ap/core'
import { exportToFile } from '../../cli/src/export-workflow.ts'
import { createConsoleApp, createConsoleContext, type ConsoleContext } from '../src/index.ts'

/** A deployment as a file: complete, the same every time, and without anything secret. */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const T = 'acme'
const BOX = 'code/save-order'
const SECRET = 'correct-horse-battery-staple'
// where a secret typed into the connection is kept
const SECRET_NAME = `ws/${T}/orders-api/live`
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let token = ''

const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': T, authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const dir = () => join(scratch, 'clients', T, 'flow')
const write = (f: string, text: string) => {
  mkdirSync(dirname(join(dir(), f)), { recursive: true })
  writeFileSync(join(dir(), f), text)
}
const component = (extra = '') => `import { defineComponent } from '@ap/components'
import { z } from 'zod'
import { Saved } from '../../../schemas/Saved.js'
${extra}
export default defineComponent({
  name: '${BOX}', kind: 'code', config: z.object({ connection: z.string().default('orders-api'), options: z.record(z.string(), z.unknown()).optional() }), input: z.object({ text: z.string() }), output: Saved,
  tools: ['table-insert'], connections: ['config.connection'],
  async run() { return { saved: true } },
})
`
const YAML = `workflow: flow
nodes:
  start: { use: triggers/email }
  kind: { use: routes/classify, config: { model: { strategy: fallback, models: [big-model, small-model] }, classes: [order, other], prompt: flow.kind }, in: { subject: $.trigger.subject, body: $.trigger.body } }
  save: { use: ${BOX}, in: { text: $.trigger.body } }
edges:
  - start -> kind
  - kind.order -> save
`
const TABLES = `tables:
  orders:
    columns: { order_no: text }
    key: [order_no]
`
const deploy = async () => {
  const r = await call('POST', '/api/clients/flow/deploy', {})
  expect([r.status, r.body.error]).toEqual([201, undefined])
  return r.body.bundleId as string
}
const get = (o: { deployment?: string; label?: string } = { label: 'draft' }) => exportWorkflow(c.p, { tenant: T, workflow: 'flow', ...o })
/** A deployment that differs from the good one in its settings or prompts only. */
const tuned = async (changes: Parameters<ConsoleContext['p']['services']['deployments']['retune']>[2]) => (await c.p.services.deployments.retune(T, good, changes, 'test')).id
const refused = async (deployment: string) => {
  const e = await get({ deployment }).then(() => undefined, (x: Error) => x)
  expect(e?.message).toMatch(/nothing was written/)
  return e!.message
}
let good = ''

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'export-'))
  write('workflow.yaml', YAML)
  write('tables.yaml', TABLES)
  write('schemas/Saved.ts', `import { z } from 'zod'\nexport const Saved = z.object({ saved: z.boolean() })\n`)
  write(`components/${BOX}/component.ts`, component())
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), env: { PATH: process.env.PATH } })
  app = createConsoleApp(c)
  await c.p.accounts.createUser({ email: 'owner@test.local', password: 'a long test passphrase', role: 'agency-owner' })
  token = (await c.p.accounts.login('owner@test.local', 'a long test passphrase')).token
  await c.p.accounts.createWorkspace({ id: T, name: T }, 'test')
  await c.p.services.prompts.addVersion(T, 'flow.kind', 'Which kind of mail is this? {{body}}')
  await c.p.services.prompts.addVersion(T, 'another-workflow.main', 'A prompt of another workflow')
  await c.vault.set(SECRET_NAME, SECRET)
  await c.p.services.connections.upsert(T, { name: 'orders-api', env: 'live', kind: 'rest', settings: { baseUrl: 'https://orders.internal.example' }, readOnly: false, secretRef: SECRET_NAME })
  good = await deploy()
}, 120_000)
afterAll(async () => {
  await c?.close()
  rmSync(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 })
})

describe('exporting a workflow', () => {
  it('holds the workflow, code, tables, prompts and settings, and names what it needs', async () => {
    const id = await tuned({ nodeConfig: { kind: { model: 'tuned-model' } } })
    const { pkg, deployment } = await get({ deployment: id })
    expect(deployment).toBe(id)
    expect(pkg).toMatchObject({ format: 'jiffy-workflow', formatVersion: 1, workflow: 'flow', nodeConfig: { kind: { model: 'tuned-model' } } })
    expect(Object.keys(pkg.ir.nodes).sort()).toEqual(['kind', 'save', 'start'])
    expect(Object.keys(pkg.code!.files).sort()).toEqual([`flow/components/${BOX}/component.ts`, 'flow/schemas/Saved.ts', 'flow/tables.yaml'])
    expect(pkg.prompts).toMatchObject({ 'flow.kind': 'Which kind of mail is this? {{body}}' })
    expect(pkg.prompts).not.toHaveProperty(['another-workflow.main'])
    expect(pkg.needs).toEqual({ connections: ['orders-api'], models: ['tuned-model'], tables: ['orders'] })
    expect((await get({ deployment: good })).pkg.needs.models).toEqual(['big-model', 'small-model'])
  })

  it('gives the same hash every time, whatever the client folder holds by then', async () => {
    const a = (await get({ deployment: good })).pkg
    write('tables.yaml', TABLES.replace('order_no: text', 'order_no: text, note: text'))
    write(`components/${BOX}/component.ts`, component('// changed later'))
    const b = (await get({ deployment: good })).pkg
    write('tables.yaml', TABLES)
    write(`components/${BOX}/component.ts`, component())
    expect(b).toEqual(a)
    expect(packageHash(JSON.parse(JSON.stringify(b)))).toBe(a.hash)
    expect(packageHash({ ...a, prompts: { ...a.prompts, 'flow.kind': 'x' } })).not.toBe(a.hash)
  })

  it('writes the file while the console runs, with no trace of the saved secret, and leaves no copy behind', async () => {
    const copies = () => readdirSync(tmpdir()).filter((f) => f.startsWith('ap-export-'))
    const before = copies()
    const out = join(scratch, 'out', 'flow.json')
    const r = await exportToFile({ tenant: T, workflow: 'flow', label: 'draft', out, dataDir: join(scratch, 'data', 'platform'), env: {} })
    const text = readFileSync(out, 'utf8')
    expect(JSON.parse(text)).toEqual(r.pkg)
    expect(r.pkg).toEqual((await get({ deployment: r.deployment })).pkg)
    for (const never of [SECRET, SECRET_NAME, 'orders.internal.example', 'owner@test.local']) expect(text).not.toContain(never)
    expect(copies()).toEqual(before)
    expect((await c.p.services.deployments.list(T, 'flow')).length).toBeGreaterThan(0) // the console's own database still answers
  }, 120_000)

  it('stops on a saved secret wherever it is, and says where without showing it', async () => {
    const setting = await refused(await tuned({ nodeConfig: { save: { options: { instructions: `use ${SECRET} to sign in` } } } }))
    expect(setting).toContain('box "save", setting "options.instructions"')
    const v = await c.p.services.prompts.addVersion(T, 'flow.kind', `The word is ${SECRET}`)
    const prompt = await refused(await tuned({ prompts: { 'flow.kind': v.id } }))
    expect(prompt).toContain('prompt "flow.kind"')
    write(`components/${BOX}/component.ts`, component(`// ${SECRET}`))
    const code = await refused(await deploy())
    write(`components/${BOX}/component.ts`, component())
    expect(code).toContain(`file flow/components/${BOX}/component.ts`)
    for (const m of [setting, prompt, code]) expect(m).not.toContain(SECRET)
  })

  it('stops on settings that look like secrets though they are not in the vault, and writes no file', async () => {
    const bad = { apiKey: 'abc', nested: { smtp_password: 'x1' }, url: 'postgres://me:hunter2@db.example/x', note: 'sk-ant-abcdefgh1234', pin: { password: 48151623 } }
    const id = await tuned({ nodeConfig: { save: { options: bad } } })
    const m = await refused(id)
    for (const place of ['apiKey', 'nested.smtp_password', 'url', 'note', 'pin.password']) expect(m).toContain(`setting "options.${place}"`)
    for (const value of ['hunter2', 'sk-ant', '48151623']) expect(m).not.toContain(value)
    const out = join(scratch, 'out', 'bad.json')
    await expect(exportToFile({ tenant: T, workflow: 'flow', deployment: id, out, dataDir: join(scratch, 'data', 'platform'), env: {} })).rejects.toThrow(/nothing was written/)
    expect(existsSync(out)).toBe(false)
  }, 120_000)

  it('lets ordinary words and paths through', async () => {
    const id = await tuned({ nodeConfig: { save: { options: { maxTokens: 500, on_pass: 'next', token: '$.trigger.id', hint: 'Basic information about the password reset, see https://help.example/a:b' } } } })
    expect((await get({ deployment: id })).pkg.nodeConfig.save).toMatchObject({ options: { maxTokens: 500 } })
  })

  it('does not guess: no live version, an unknown name, or a prompt that was never fixed', async () => {
    await expect(get({})).rejects.toThrow(/no live deployment.*--label \(draft\)/)
    await expect(get({ deployment: 'bnd_nope' })).rejects.toThrow(/no deployment bnd_nope/)
    await expect(exportWorkflow(c.p, { tenant: 'nope', workflow: 'flow' })).rejects.toThrow(/no workspace "nope"/)
    await expect(exportWorkflow(c.p, { tenant: T, workflow: 'nope' })).rejects.toThrow(/Deployed workflows: flow/)
    const id = await tuned({ nodeConfig: { kind: { prompt: 'flow.later' } } })
    await c.p.services.prompts.addVersion(T, 'flow.later', 'Written after the deployment')
    await expect(get({ deployment: id })).rejects.toThrow(/no fixed version of the prompt flow.later/)
  })

  it('asks for a new deployment when the old one does not hold its tables.yaml', async () => {
    rmSync(join(dir(), 'tables.yaml'))
    const id = await deploy()
    write('tables.yaml', TABLES)
    await expect(get({ deployment: id })).rejects.toThrow(/does not hold tables.yaml/)
  })
})
