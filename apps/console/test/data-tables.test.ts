import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, type ConsoleContext } from '../src/index.ts'

const PASS = 'a long test passphrase'
const YAML = `tables:
  orders:
    columns:
      order_no: text
      total: number
    key: [order_no]
`
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
const tokens: Record<string, string> = {}

const call = async (method: string, path: string, body?: unknown, who = 'owner', tenant = 'acme') => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': tenant, authorization: `Bearer ${tokens[who]}` }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const file = () => join(scratch, 'clients', 'acme', 'shop', 'tables.yaml')

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'jiffy-tables-'))
  mkdirSync(join(scratch, 'clients', 'acme', 'shop'), { recursive: true })
  c = await createConsoleContext({ repoRoot: scratch, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH } })
  app = createConsoleApp(c)
  await ensureFirstOwner(c, { email: 'owner@test.local', password: PASS })
  const acc = c.p.accounts
  await acc.createWorkspace({ id: 'acme', name: 'Acme' }, 'test')
  await acc.createWorkspace({ id: 'other', name: 'Other' }, 'test')
  await acc.createUser({ email: 'builder@test.local', password: PASS, role: 'agency-builder' })
  await acc.createUser({ email: 'client@test.local', password: PASS, role: 'client-admin', tenantId: 'acme' })
  for (const who of ['owner', 'builder', 'client']) tokens[who] = (await acc.login(`${who}@test.local`, PASS)).token
}, 120000)
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('data tables of a client folder', () => {
  it('starts with nothing declared and nothing to apply', async () => {
    const r = await call('GET', '/api/clients/shop/tables')
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ content: null, plan: { changes: [], statements: [], refused: [], hash: expect.any(String) }, tables: [], history: [] })
  })

  it('saves the file only when it can be read, and shows the SQL it would run', async () => {
    const bad = await call('PUT', '/api/clients/shop/tables', { content: YAML.replace('number', 'money') }, 'builder')
    expect(bad.status).toBe(400)
    expect(bad.body.error).toMatch(/total/)
    expect(existsSync(file())).toBe(false)

    const saved = await call('PUT', '/api/clients/shop/tables', { content: YAML }, 'builder')
    expect(saved.status).toBe(200)
    expect(readFileSync(file(), 'utf8')).toBe(YAML)
    expect(saved.body.plan.statements[0]).toMatch(/^create table "ct_/)
    expect(saved.body.tables).toEqual([])
  })

  it('applies only on the owner\'s click, and only the SQL that was shown', async () => {
    const { plan } = (await call('GET', '/api/clients/shop/tables', undefined, 'builder')).body
    expect((await call('POST', '/api/clients/shop/tables/apply', { hash: plan.hash }, 'builder')).status).toBe(403)
    for (const [m, path] of [['GET', 'tables'], ['PUT', 'tables'], ['POST', 'tables/apply']] as const) {
      expect((await call(m, `/api/clients/shop/${path}`, m === 'GET' ? undefined : {}, 'client')).status).toBe(403)
    }
    expect((await call('POST', '/api/clients/shop/tables/apply', { hash: 'old' })).status).toBe(409)

    const done = await call('POST', '/api/clients/shop/tables/apply', { hash: plan.hash })
    expect(done.status).toBe(200)
    expect(done.body.plan.statements).toEqual([])
    expect(done.body.tables).toEqual([{ name: 'orders', columns: { order_no: 'text', total: 'number' }, key: ['order_no'], required: [] }])
    expect(done.body.history).toEqual([{ table: 'orders', statements: plan.statements, by: expect.stringContaining('owner'), at: expect.any(String) }])
  })

  it('shows why a change is refused and will not apply it', async () => {
    const r = await call('PUT', '/api/clients/shop/tables', { content: YAML.replace('      total: number\n', '') })
    expect(r.status).toBe(200)
    expect(r.body.plan.refused).toEqual([expect.stringMatching(/total/)])
    const no = await call('POST', '/api/clients/shop/tables/apply', { hash: r.body.plan.hash })
    expect(no.status).toBe(409)
    expect(no.body.error).toMatch(/Nothing was changed/)
  })

  it('is the workspace\'s own: the same folder name elsewhere sees none of it', async () => {
    mkdirSync(join(scratch, 'clients', 'other', 'shop'), { recursive: true })
    const r = await call('GET', '/api/clients/shop/tables', undefined, 'owner', 'other')
    expect(r.body).toMatchObject({ content: null, tables: [], history: [] })
    expect((await call('GET', '/api/clients/nobody/tables')).status).toBe(404)
  })
})
