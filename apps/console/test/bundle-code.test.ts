import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { codeHere, isolatedCode, packCode } from '@ap/builder'
import { createPlatform } from '@ap/control-api'
import { createConsoleApp, createConsoleContext, type ConsoleContext } from '../src/index.ts'

/** A deployment carries its own code: what a client folder holds later, or whether it is there at all, does not matter to a run. */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const T = 'acme'
const BOX = 'code/who-am-i'
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let token = ''

const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': T, authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const write = (f: string, text: string) => {
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, text)
}
const component = (says: string) => `import { defineComponent } from '@ap/components'
import { z } from 'zod'
import { Who } from '../../../schemas/index.js'
export default defineComponent({
  name: '${BOX}', kind: 'code', config: z.object({ loud: z.boolean().default(false) }), input: z.object({ text: z.string() }), output: Who,
  async run({ config }) { return { who: config.loud ? '${says}!' : '${says}' } },
})
`
const dir = () => join(scratch, 'clients', T, 'flow')
const code = (says: string) => write(join(dir(), 'components', BOX, 'component.ts'), component(says))
const YAML = `workflow: flow
nodes:
  start: { use: triggers/email }
  desk: { use: reviews/person, config: { who: desk, question: Go on? }, in: { data: $.trigger } }
  who: { use: ${BOX}, in: { text: $.trigger.body } }
edges:
  - start -> desk
  - desk.approved -> who
`
const deploy = async () => {
  const r = await call('POST', '/api/clients/flow/deploy', {})
  expect([r.status, r.body.error]).toEqual([201, undefined])
  return r.body.bundleId as string
}
let n = 0
const start = async () => {
  const id = `m${++n}`
  return (await c.p.services.ingress.api(T, 'flow', { messageId: id, from: 'a@b.example', subject: 's', body: 'hello', attachments: [] }, { label: 'draft', requestId: id }) as { runId: string }).runId
}
const get = async (id: string) => (await c.p.services.runs.get(T, id))!
const approve = async (runId: string) => {
  const review = (await c.p.services.runs.openReviews(T)).find((r) => r.runId === runId)!
  await c.p.services.runs.answerReview(T, review.id, { decision: 'approved', by: 'desk' })
}
/** Runs a new run to its end and says what the custom box answered. */
const answer = async (p: Pick<ConsoleContext['p'], 'worker'> = c.p) => {
  const id = await start()
  await p.worker.drain()
  await approve(id)
  await p.worker.drain()
  const d = await get(id)
  return d.run.status === 'finished' ? d.nodes.find((x) => x.nodeId === 'who')!.output.who : `${d.run.status}: ${d.run.error}`
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'bundle-code-'))
  write(join(dir(), 'workflow.yaml'), YAML)
  write(join(dir(), 'schemas', 'index.ts'), `export * from './Who.ts'\n`)
  write(join(dir(), 'schemas', 'Who.ts'), `import { z } from 'zod'\nexport const Who = z.object({ who: z.string() })\n`)
  code('one')
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH } })
  app = createConsoleApp(c)
  await c.p.accounts.createUser({ email: 'owner@test.local', password: 'a long test passphrase', role: 'agency-owner' })
  token = (await c.p.accounts.login('owner@test.local', 'a long test passphrase')).token
  await c.p.accounts.createWorkspace({ id: T, name: T }, 'test')
})
afterAll(async () => {
  await c?.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('the code inside a deployment', () => {
  it('holds the component and the files it imports, and lists of deployments leave it out', async () => {
    const b = (await c.p.services.deployments.get(T, await deploy()))!
    expect(b.code!.components).toEqual({ [BOX]: `flow/components/${BOX}/component.ts` })
    expect(Object.keys(b.code!.files).sort()).toEqual([`flow/components/${BOX}/component.ts`, 'flow/schemas/Who.ts', 'flow/schemas/index.ts'])
    expect((await c.p.services.deployments.list(T, 'flow'))[0]).not.toHaveProperty('code')
  })

  it('runs on a worker that has no client folder and never loaded the component', async () => {
    await deploy()
    const worker = await createPlatform({ database: c.p.root, documentsDir: join(scratch, 'files'), env: c.env })
    renameSync(join(scratch, 'clients'), join(scratch, 'moved'))
    try {
      expect(worker.registry.scoped(T).has(BOX)).toBe(false)
      expect(await answer(worker)).toBe('one')
    } finally {
      renameSync(join(scratch, 'moved'), join(scratch, 'clients'))
      await worker.close()
    }
  })

  it('a waiting run finishes on the code it started with, after a Save and a new deployment', async () => {
    await deploy()
    const old = await start()
    await c.p.worker.drain()
    expect((await get(old)).run.status).toBe('waiting')
    const saved = await call('PUT', '/api/components/source', { name: BOX, content: component('two') })
    expect(saved.body.load.failed).toEqual([])
    expect(await answer()).toBe('one') // saved, but not deployed yet
    await deploy()
    expect(await answer()).toBe('two')
    await approve(old)
    await c.p.worker.drain()
    expect((await get(old)).nodes.find((x) => x.nodeId === 'who')!.output.who).toBe('one')
  })

  it('a setting change, a prompt change and new wiring keep the code', async () => {
    code('three')
    const base = await deploy()
    code('not deployed')
    for (const [body, want] of [[{ baseBundleId: base, nodeConfig: { who: { loud: true } } }, 'three!'], [{ baseBundleId: base, prompts: {} }, 'three'], [{ yaml: YAML.replace('Go on?', 'Carry on?') }, 'three']] as const) {
      const r = await call('POST', '/v1/workflows/flow/bundles', body)
      expect([r.status, r.body.error]).toEqual([201, undefined])
      expect(await answer()).toBe(want)
    }
  })

  it('compare shows the files that changed', async () => {
    code('four')
    const a = await deploy()
    code('five')
    const b = await deploy()
    const r = (await call('GET', `/v1/workflows/flow/compare?from=${a}&to=${b}`)).body
    expect(r.code).toEqual([{ file: `flow/components/${BOX}/component.ts`, from: component('four'), to: component('five') }])
  })

  it('an older deployment that holds only a path says to deploy again, and cannot go live', async () => {
    const made = (await c.p.services.deployments.get(T, await deploy()))!
    const old = await c.p.services.deployments.createBundle(T, { workflow: 'flow', ir: made.ir, codeRef: made.codeRef! })
    await c.p.services.deployments.setLabel(T, 'flow', 'draft', old.id)
    const id = await start()
    await c.p.worker.drain()
    expect((await get(id)).run).toMatchObject({ status: 'failed', error: `This deployment does not hold the code of ${BOX}. Deploy this workflow again.` })
    await expect(c.p.services.deployments.setLabel(T, 'flow', 'live', old.id)).rejects.toThrow(/Deploy this workflow again/)
  })

  it('stored code that does not match its hash is not run', async () => {
    const id = await deploy()
    await c.p.root.query(`update bundles set code = jsonb_set(code, array['files', $2::text], to_jsonb($3::text)) where id = $1`, [id, `flow/components/${BOX}/component.ts`, component('changed')])
    const run = await start()
    await c.p.worker.drain()
    expect((await get(run)).run).toMatchObject({ status: 'failed', error: expect.stringContaining('does not match its hash') })
  })
})

describe('packing and loading', () => {
  const ir = { nodes: { who: { use: BOX } } } as any
  it('refuses a component that imports a file outside the workspace', async () => {
    const root = join(scratch, 'pack', 'ws')
    write(join(scratch, 'pack', 'secret.ts'), 'export const s = 1\n')
    write(join(root, 'f', 'components', BOX, 'component.ts'), `import { s } from '../../../../../secret.ts'\nexport default s\n`)
    await expect(packCode({ workspaceDir: root, client: 'f', ir })).rejects.toThrow(/outside the workspace/)
  })
  it('refuses a tables.yaml that is a link to a file elsewhere, and more code than an import takes', async () => {
    const root = join(scratch, 'pack-2', 'ws')
    write(join(scratch, 'pack-2', 'outside', 'tables.yaml'), 'tables: {}\n')
    mkdirSync(root, { recursive: true })
    // a linked folder: Windows lets anyone make one, unlike a linked file
    symlinkSync(join(scratch, 'pack-2', 'outside'), join(root, 'linked'), 'junction')
    await expect(packCode({ workspaceDir: root, client: 'linked', ir })).rejects.toThrow(/outside the workspace/)
    write(join(root, 'big', 'components', BOX, 'component.ts'), `import data from './data.json'\nexport default data\n`)
    write(join(root, 'big', 'components', BOX, 'data.json'), JSON.stringify('x'.repeat(11 * 1024 * 1024)))
    await expect(packCode({ workspaceDir: root, client: 'big', ir })).rejects.toThrow(/larger than 10 MB/)
  })
  it('a box that imports a part of zod is packed without it, and runs', async () => {
    const root = join(scratch, 'pack-3', 'ws')
    write(join(root, 'f', 'components', BOX, 'component.ts'), component('part').replace(`from 'zod'`, `from 'zod/v4'`).replace(/^import \{ Who.*$/m, 'const Who = z.object({ who: z.string() })'))
    const code = (await packCode({ workspaceDir: root, client: 'f', ir }))!
    expect(Object.keys(code.files)).toEqual([`f/components/${BOX}/component.ts`])
    const [def] = await isolatedCode({ repoRoot, zodDir: join(repoRoot, 'node_modules', 'zod'), cacheDir: join(scratch, 'cache') }).load(code, 't')
    expect(def.name).toBe(BOX)
  })
  it('never reads a file that is not in the deployment, and has nothing to pack for library boxes', async () => {
    const onDisk = join(scratch, 'pack', 'secret.ts').replace(/\\/g, '/')
    const cacheDir = join(scratch, 'cache')
    for (const loader of [isolatedCode({ repoRoot, zodDir: join(repoRoot, 'node_modules', 'zod'), cacheDir }), codeHere({ cacheDir })])
      for (const spec of [onDisk, '../../../secret.ts', 'node:fs', 'fs', 'esbuild', '@ap/control-api']) {
        const code = { version: 1 as const, components: { [BOX]: 'f/c.ts' }, files: { 'f/c.ts': `import * as s from ${JSON.stringify(spec)}\nexport default s\n` } }
        await expect(loader.load(code, 't')).rejects.toThrow(/not part of this deployment/)
        await expect(loader.check(code)).rejects.toThrow(/not part of this deployment/)
      }
    expect(await packCode({ workspaceDir: join(scratch, 'clients', T), client: 'flow', ir: { nodes: { a: { use: 'agents/read-order' } } } as any })).toBeUndefined()
  })
})
