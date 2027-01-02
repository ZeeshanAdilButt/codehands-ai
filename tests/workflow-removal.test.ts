import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { writeFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createConsoleApp, createConsoleContext, type ConsoleContext } from '../apps/console/src/index.ts'

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const T = 'demo-shop'
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let token = ''

const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': T, authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'removal-'))
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH }, modelFetch: async () => Response.json({ data: [] }) })
  app = createConsoleApp(c)
  await c.p.accounts.createUser({ email: 'owner@test.local', password: 'a long test passphrase', role: 'agency-owner' })
  token = (await c.p.accounts.login('owner@test.local', 'a long test passphrase')).token
})
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('workflow removal', () => {
  it('protects an assistant workflow until disconnected and removes only the deployment', async () => {
    const { body: assistant } = await call('POST', '/v1/assistants', { title: 'Help desk' })
    expect(assistant.workflow).toBe('assistant-help-desk')
    const url = `/api/clients/${assistant.workflow}/remove`
    const mode = { deployedOnly: true }
    const preview = await call('POST', url, mode)
    expect(preview.body.blockers).toContain('Disconnect assistant "help-desk" first.')
    const confirm = { ...mode, confirm: assistant.workflow, revision: preview.body.revision }
    expect((await call('POST', url, confirm)).status).toBe(409)
    await call('DELETE', '/v1/assistants/help-desk')
    expect((await call('POST', url, mode)).body.blockers).toEqual([])
    expect((await call('POST', url, confirm)).body).toEqual({ removed: true })
    expect((await call('POST', url, mode)).status).toBe(404)
  })


  it('rechecks schedules on confirmation and preserves the deployed version', async () => {
    const dir = join(scratch, 'clients', T, 'sample')
    mkdirSync(dir, { recursive: true })
    const yaml = 'workflow: test-removal\nnodes:\n  start:\n    use: triggers/email\nedges: []\n'
    writeFileSync(join(dir, 'workflow.yaml'), yaml)
    const url = '/api/clients/sample/remove'
    const dep = await call('POST', '/api/clients/sample/deploy', {})
    expect(dep.status, JSON.stringify(dep.body)).toBe(201)
    const preview = await call('POST', url, {})
    expect(preview.status, JSON.stringify(preview.body)).toBe(200)
    const confirm = { confirm: 'sample', revision: preview.body.revision }
    const db = c.p.root.forTenant(T)
    await db.query("insert into schedules (tenant_id,id,workflow,name,kind,paused) values ($1,'s','test-removal','Daily','interval',false)", [T])
    expect((await call('POST', url, confirm)).body.error).toContain('active schedule')
    await db.query("update schedules set paused = true where id = 's'")
    expect((await call('POST', url, confirm)).body.error).toContain('paused schedule')
    expect(existsSync(dir)).toBe(true)
    await db.query("delete from schedules where id = 's'")
    expect((await call('POST', url, { ...confirm, confirm: 'wrong' })).status).toBe(409)
    const removed = await call('POST', url, confirm)
    expect(removed.body).toEqual({ removed: true })
    expect(existsSync(dir)).toBe(false)
    await expect(c.p.quality.schedules.create(T, { workflow: 'test-removal', name: 'Daily', intervalSeconds: 3600 })).rejects.toThrow(/no deployment/)
    expect((await call('GET', '/v1/workflows')).body).not.toContainEqual(expect.objectContaining({ name: 'test-removal' }))
    expect(await db.query("select id from bundles where workflow = 'test-removal'")).toHaveLength(1)
  })
})
