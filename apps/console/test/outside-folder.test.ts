import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { ScriptedProvider } from '@ap/ai-providers'
import { COMPONENT_TS, SCRIPT_REPLIES } from '../../../packages/builder/test/fixture.ts'
import { createConsoleApp, createConsoleContext, type ConsoleContext } from '../src/index.ts'

/** `pnpm start` with JIFFY_CLIENTS_DIR and JIFFY_DATA_DIR outside the repository, where no `node_modules` can be found. */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const T = 'demo-shop'
const BOX = 'code/summarise-order'
let c: ConsoleContext | undefined
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let token = ''

const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': T, authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const POST = (p: string, b: unknown = {}) => call('POST', p, b)
const file = () => join(scratch, 'clients', T, 'demo-orders', 'components', BOX, 'component.ts')
const start = async () => {
  const scripted = new ScriptedProvider([...SCRIPT_REPLIES, { files: [{ path: `components/${BOX}/component.ts`, content: COMPONENT_TS }], notes: 'Wrote the summary component.' }])
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH }, extraProviders: [scripted] })
  app = createConsoleApp(c)
  await c.p.accounts.createUser({ email: 'owner@test.local', password: 'a long test passphrase', role: 'agency-owner' })
  token = (await c.p.accounts.login('owner@test.local', 'a long test passphrase')).token
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'outside-'))
  await start()
})
afterAll(async () => {
  await c?.close()
  rmSync(scratch, { recursive: true, force: true })
})

/** Vitest finds zod for a file in any folder, so only a process started like `pnpm start` shows whether the console can. */
const loadedByStart = async () => {
  const script = join(scratch, 'start.mts')
  const out = join(scratch, 'loaded.json')
  writeFileSync(script, `import { writeFileSync } from 'node:fs'
const { createConsoleContext } = await import(${JSON.stringify(pathToFileURL(join(repoRoot, 'apps/console/src/context.ts')).href)})
const c = await createConsoleContext({ dataDir: ${JSON.stringify(join(scratch, 'data-2'))}, clientsDir: ${JSON.stringify(join(scratch, 'clients'))}, memory: true, env: {} })
const def = c.p.components.for(${JSON.stringify(T)}).get(${JSON.stringify(BOX)})
// the schema must be built with the app's own zod, or the engine refuses the component's shapes
const { z } = await import(${JSON.stringify(pathToFileURL(join(repoRoot, 'node_modules/zod/index.js')).href)})
writeFileSync(${JSON.stringify(out)}, JSON.stringify({ name: def?.name, sameZod: def?.input instanceof z.ZodType }))
await c.close()
process.exit(0)
`)
  await promisify(execFile)(process.execPath, [join(repoRoot, 'node_modules/tsx/dist/cli.mjs'), script], { cwd: repoRoot, timeout: 120_000 })
  return JSON.parse(readFileSync(out, 'utf8'))
}

describe('a clients folder outside the repository', () => {
  it('builds a component whose checks all pass, and Accept loads it', async () => {
    const first = await POST('/api/interviews', { client: 'Demo Orders', provider: 'scripted', blueprint: 'none', text: 'Orders come in by email and we put them into our ERP.' })
    const id = first.body.interview.id
    await POST(`/api/interviews/${id}/turn`, { provider: 'scripted', answers: [{ questionId: 'q1', text: 'An ERP we read, and write orders to' }, { questionId: 'q2', text: 'Safe when all products exist and the total is under 10000' }] })
    await POST(`/api/interviews/${id}/turn`, { provider: 'scripted', answers: [{ questionId: 'q3', text: 'Stop and retry' }] })
    await POST(`/api/interviews/${id}/generate`)
    const buildId = (await POST('/api/clients/demo-orders/builds', { provider: 'scripted', boxes: 'all', repairs: 0 })).body.id
    await c!.buildsFor(T).idle()
    const rec = (await call('GET', `/api/builds/${buildId}`)).body
    expect(rec.checks.filter((k: any) => k.status === 'fail')).toEqual([])
    const r = await POST(`/api/builds/${buildId}/accept`)
    expect(r.status).toBe(200)
    expect(r.body.loaded).toMatchObject({ loaded: expect.arrayContaining([BOX]), failed: [] })
    expect(existsSync(file())).toBe(true)
  })

  it('loads the new code after Save on the Code tab', async () => {
    const before = c!.p.components.for(T).get(BOX)
    const r = await call('PUT', '/api/components/source', { name: BOX, content: readFileSync(file(), 'utf8') + '\nexport const saved = true\n' })
    expect(r.status).toBe(200)
    expect(r.body.checks.filter((k: any) => k.status === 'fail')).toEqual([])
    expect(r.body.load).toMatchObject({ loaded: expect.arrayContaining([BOX]), failed: [] })
    expect(c!.p.components.for(T).get(BOX)).not.toBe(before)
  })

  it('loads the component again on the next start', async () => {
    await c!.close()
    c = undefined
    await start()
    expect(c!.p.components.for(T).has(BOX)).toBe(true)
  })

  it('loads the component in a process started like pnpm start', async () => {
    expect(await loadedByStart()).toEqual({ name: BOX, sameZod: true })
  })
})
