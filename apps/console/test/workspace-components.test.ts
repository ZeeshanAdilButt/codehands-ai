import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ComponentRegistry, type ComponentDef } from '@ap/core'
import { createConsoleApp, createConsoleContext, type ConsoleContext } from '../src/index.ts'

/** Components built under the same name in two workspaces, and in two workflows of one workspace, never stand in for each other. */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const BOX = 'code/who-am-i'
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let token = ''

const call = async (tenant: string, method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': tenant, authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const write = (f: string, text: string) => {
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, text)
}
const component = (name: string, says: string) => `import { z } from 'zod'
import { defineComponent } from '@ap/components'
export default defineComponent({
  name: '${name}', kind: 'code', description: 'Says ${says}',
  config: z.object({}), input: z.object({ text: z.string() }), output: z.object({ who: z.string() }),
  async run() {
    await new Promise((r) => setTimeout(r, 50)) // long enough for the runs to overlap
    return { who: '${says}' }
  },
})
`
const flow = (tenant: string, name: string, says: string) => {
  const dir = join(scratch, 'clients', tenant, name)
  write(join(dir, 'workflow.yaml'), `workflow: ${name}
nodes:
  start: { use: triggers/email }
  who: { use: ${BOX}, in: { text: $.trigger.body } }
edges:
  - start -> who
`)
  write(join(dir, 'components', BOX, 'component.ts'), component(BOX, says))
}
const deploy = async (tenant: string, name: string) => {
  const r = await call(tenant, 'POST', `/api/clients/${name}/deploy`, {})
  expect([r.status, r.body.error, r.body.check?.errors]).toEqual([201, undefined, undefined])
  return r.body.bundleId as string
}
const start = async (tenant: string, name: string, id: string) =>
  (await c.p.services.ingress.api(tenant, name, { messageId: id, from: 'a@b.example', subject: 's', body: 'hello', attachments: [] }, { label: 'draft', requestId: id }) as { runId: string }).runId
const said = async (tenant: string, runId: string) => {
  const d = (await c.p.services.runs.get(tenant, runId))!
  expect([d.run.status, d.run.error]).toEqual(['finished', null])
  return d.nodes.find((n) => n.nodeId === 'who')!.output.who
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'workspaces-'))
  flow('acme', 'invoices', 'acme invoices')
  flow('acme', 'receipts', 'acme receipts')
  flow('beta', 'invoices', 'beta invoices')
  write(join(scratch, 'clients', 'beta', 'invoices', 'components', 'code', 'beta-only', 'component.ts'), component('code/beta-only', 'beta only'))
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH } })
  app = createConsoleApp(c)
  await c.p.accounts.createUser({ email: 'owner@test.local', password: 'a long test passphrase', role: 'agency-owner' })
  token = (await c.p.accounts.login('owner@test.local', 'a long test passphrase')).token
  for (const id of ['acme', 'beta']) await c.p.accounts.createWorkspace({ id, name: id }, 'test')
})
afterAll(async () => {
  await c?.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('components of the same name', () => {
  it('each deployment runs its own, also when the runs overlap in one worker', async () => {
    const flows = [['acme', 'invoices'], ['acme', 'receipts'], ['beta', 'invoices']] as const
    for (const [t, n] of flows) await deploy(t, n)
    const ids = await Promise.all(flows.map(([t, n]) => start(t, n, `${t}-${n}`)))
    await Promise.all(flows.map(([t], i) => c.p.engine.process(t, ids[i])))
    expect(await Promise.all(flows.map(([t], i) => said(t, ids[i])))).toEqual(['acme invoices', 'acme receipts', 'beta invoices'])
  })

  it('a workspace never sees the components of another one', async () => {
    const names = async (t: string) => (await call(t, 'GET', '/v1/components')).body.map((d: any) => d.name)
    expect(await names('beta')).toContain('code/beta-only')
    expect(await names('acme')).not.toContain('code/beta-only')
    expect(await names('acme')).toContain('agents/read-order')
    expect(c.catalog('acme').map((e) => e.name)).not.toContain('code/beta-only')
    expect((await call('acme', 'GET', '/api/components/source?name=code/beta-only')).status).toBe(404)
    // the platform's own library is not changed by what a client built
    expect(c.p.registry.has(BOX)).toBe(false)
  })

  it('a deployment that names a folder of another workspace does not get its code', async () => {
    const mine = (await c.p.services.deployments.list('acme', 'invoices'))[0]
    const b = await c.p.services.deployments.createBundle('acme', { workflow: 'invoices', ir: mine.ir, codeRef: 'clients/beta/invoices' })
    await c.p.services.deployments.setLabel('acme', 'invoices', 'draft', b.id)
    const id = await start('acme', 'invoices', 'borrowed')
    await c.p.engine.process('acme', id)
    const { run } = (await c.p.services.runs.get('acme', id))!
    expect([run.status, run.error]).toEqual(['failed', expect.stringContaining('Deploy this workflow again')])
    // nor does a screen that shows it
    expect((await c.p.componentsOf('acme', b)).get(BOX)?.description).toMatch(/^Says acme /)
  })

  it('a prompt or setting change keeps the deployment on its own components', async () => {
    const base = await deploy('acme', 'invoices')
    const b = await c.p.services.deployments.retune('acme', base, {})
    await c.p.services.deployments.setLabel('acme', 'invoices', 'draft', b.id)
    const id = await start('acme', 'invoices', 'retuned')
    await c.p.engine.process('acme', id)
    expect(await said('acme', id)).toBe('acme invoices')
  })
})

describe('the boxes a workflow sees', () => {
  const def = (name: string, description: string) => ({ name, description }) as ComponentDef

  it('are those of its folder, then the workspace, then the library, and only what clients built is forgotten', () => {
    const library = new ComponentRegistry().register(def('code/library', 'library'))
    library.folder('t1', 'clients/t1/b').put(def('code/shared', 'b'))
    library.folder('t1', 'clients/t1/b').put(def('code/extra', 'b'))
    library.folder('t1', 'clients/t1/a').put(def('code/shared', 'a'))
    library.folder('t1', 'clients/t1/c')
    const seen = (r: ComponentRegistry) => ['code/shared', 'code/extra', 'code/library'].map((n) => r.get(n)?.description)
    expect(seen(library.scoped('t1', 'clients/t1/a'))).toEqual(['a', 'b', 'library'])
    expect(seen(library.scoped('t1', 'clients/t1/b'))).toEqual(['b', 'b', 'library'])
    expect(library.scoped('t1', 'clients/t1/a').list().map((d) => d.name).sort()).toEqual(['code/extra', 'code/library', 'code/shared'])
    // another workspace sees nothing of it, also when it names the folder
    expect(seen(library.scoped('t2'))).toEqual([undefined, undefined, 'library'])
    expect(seen(library.scoped('t2', 'clients/t1/a'))).toEqual([undefined, undefined, 'library'])
    expect(seen(library)).toEqual([undefined, undefined, 'library'])
    library.clearWorkspaces()
    expect(seen(library.scoped('t1', 'clients/t1/a'))).toEqual([undefined, undefined, 'library'])
  })

  it('never have the name of a library box, in a folder or in a deployment', () => {
    const library = new ComponentRegistry().register(def('code/library', 'library'))
    expect(() => library.folder('t1', 'clients/t1/a').put(def('code/library', 'a'))).toThrow(/platform's own library/)
    expect(() => library.with([def('code/library', 'stored')])).toThrow(/platform's own library/)
  })

  it('stay unknown when the folder has one that was refused, though another folder has a good one', () => {
    const library = new ComponentRegistry()
    library.folder('t1', 'clients/t1/b').put(def('code/shared', 'b'))
    library.folder('t1', 'clients/t1/a').refuse('code/shared', 'it does not load', 'a')
    const a = library.scoped('t1', 'clients/t1/a')
    expect([a.get('code/shared'), a.whyNot('code/shared')]).toEqual([undefined, 'it does not load'])
    expect(library.scoped('t1', 'clients/t1/b').get('code/shared')?.description).toBe('b')
  })
})
