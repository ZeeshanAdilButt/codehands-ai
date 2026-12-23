import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDatabase, MemoryVault } from '@ap/adapters'
import { ConnectionService } from '@ap/services'
import { createApp, createPlatform, type Platform } from '@ap/control-api'

const T = 'acme'
/** What a server's environment holds: its own settings next to the secrets of connections. */
const ENV = {
  AP_API_KEY: 'platform-key',
  AP_SETUP_TOKEN: 'platform-setup',
  AP_GOOGLE_CLIENT_SECRET: 'platform-oauth',
  DATABASE_URL: 'postgres://platform',
  ANTHROPIC_API_KEY: 'platform-model',
  SMTP_URL: 'smtp://platform',
  'ws/acme/review-slack-webhook': 'platform-webhook',
  'ws/acme/other/live': 'other-connection',
  'ws/acme/crm/live': 'typed-here',
  AP_CONNECTION_CRM: 'for-connections',
  CRM_KEY: 'ordinary',
}
const PLATFORM = ['AP_API_KEY', 'AP_SETUP_TOKEN', 'AP_GOOGLE_CLIENT_SECRET', 'DATABASE_URL', 'database_url', 'ANTHROPIC_API_KEY', 'SMTP_URL']

let p: Platform
let cs: ConnectionService
let seen: string | undefined

beforeAll(async () => {
  p = await createPlatform()
  await p.services.admin.ensureTenant(T)
  const target = await createPgliteDatabase()
  cs = new ConnectionService(p.root, new MemoryVault({ ...ENV, database_url: 'postgres://platform' }), {
    database: { mem: async (c) => ((seen = c.secret), target) },
    http: { mem: async (c) => ((seen = c.secret), { request: async () => ({ status: 200, headers: {}, body: {} }) }) },
  })
})
afterAll(() => p.close())

const row = (secretRef: string, name = 'crm') => ({ name, env: 'live', kind: 'mem', settings: {}, readOnly: true, secretRef })
/** A row as an earlier version saved it: written straight to the table, past today's rule for saving. */
const old = (name: string, ref: string) =>
  p.root.forTenant(T).query(`insert into connections (tenant_id, name, env, kind, settings, read_only, secret_ref) values ($1,$2,'live','mem','{}'::jsonb,true,$3)`, [T, name, ref])

describe('which secrets a connection may name', () => {
  it('saving refuses the server settings, other workspace secrets and unprefixed names', async () => {
    for (const ref of [...PLATFORM, 'ws/acme/review-slack-webhook', 'ws/acme/other/live', 'ws/else/crm/live', 'mcp:acme:email', 'slack-signing:acme:x', 'CRM_KEY']) {
      await expect(cs.upsert(T, row(ref)), ref).rejects.toThrow(/AP_CONNECTION_/)
    }
    expect(await cs.list(T)).toEqual([])
  })

  it('saving allows the prefix and the secret typed for this connection', async () => {
    for (const [ref, value] of [['AP_CONNECTION_CRM', 'for-connections'], ['ws/acme/crm/live', 'typed-here']]) {
      await cs.upsert(T, row(ref))
      await cs.http(T, 'crm', 'live')
      expect(seen).toBe(value)
    }
  })

  it('a connection saved earlier under an ordinary name keeps working, and can be saved again', async () => {
    await old('erp', 'CRM_KEY')
    await cs.database(T, 'erp', 'live')
    expect(seen).toBe('ordinary')
    await cs.upsert(T, { ...row('CRM_KEY', 'erp'), readOnly: false })
    await cs.http(T, 'erp', 'live')
    expect(seen).toBe('ordinary')
  })

  it('a row that already names a server setting is never read, not even to say whether it is set', async () => {
    let i = 0
    for (const ref of PLATFORM) {
      const name = `bad${i++}`
      await old(name, ref)
      seen = undefined
      await expect(cs.database(T, name, 'live'), ref).rejects.toThrow(/AP_CONNECTION_/)
      await expect(cs.http(T, name, 'live'), ref).rejects.toThrow(/AP_CONNECTION_/)
      await expect(cs.upsert(T, row(ref, name)), ref).rejects.toThrow(/AP_CONNECTION_/)
      expect(seen).toBeUndefined()
      expect((await cs.list(T)).find((c) => c.name === name)).toMatchObject({ secretSet: false, secretRefused: expect.stringMatching(/AP_CONNECTION_/) })
    }
  })

  it('the API says why, on save and on test', async () => {
    const app = createApp(p, { apiKey: 'k-test' })
    const headers = { authorization: 'Bearer k-test', 'x-tenant-id': T, 'x-role': 'agency-builder', 'content-type': 'application/json' }
    const put = await app.request('/v1/connections/x', { method: 'PUT', headers, body: JSON.stringify({ kind: 'rest', settings: { baseUrl: 'https://x.example' }, secretRef: 'AP_API_KEY' }) })
    expect(put.status).toBe(400)
    expect(JSON.stringify(await put.json())).toContain('AP_CONNECTION_')
    const test = await app.request('/v1/connections/bad0/test', { method: 'POST', headers, body: '{}' })
    expect(await test.json()).toMatchObject({ ok: false, detail: expect.stringMatching(/AP_CONNECTION_/) })
  })

  it('an MCP source cannot take the name under which the Slack signing secret is kept', async () => {
    await expect(p.services.mcp.upsertSource(T, { name: 'slack-signing', transportType: 'http', url: 'https://x.example', token: 't' })).rejects.toThrow(/reserved/)
  })
})
