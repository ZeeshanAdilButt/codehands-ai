import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { z } from 'zod'
import { exit, parseWorkflowYaml } from '@ap/core'
import { defineComponent } from '@ap/components'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import { basicLib } from './helpers.ts'

const T = 'demo-shop'
const erp = defineComponent({
  kind: 'code',
  name: 'code/ask-erp',
  config: z.object({}),
  input: z.object({}),
  output: z.object({}),
  ports: ['out'],
  connections: ['erp'],
  async run() {
    return exit('out', {})
  },
})

let p: Platform
let app: ReturnType<typeof createApp>
const secrets = new Map<string, string>()
const vault = {
  get: async (ref: string) => secrets.get(ref),
  set: async (ref: string, value: string) => void secrets.set(ref, value),
  delete: async (ref: string) => secrets.delete(ref),
}

const call = async (method: string, path: string, body?: unknown) => {
  const r = await app.request(path, {
    method,
    headers: { authorization: 'Bearer k', 'x-tenant-id': T, 'x-role': 'agency-owner', ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return { status: r.status, body: (await r.json()) as any }
}
const connection = (name: string, secret: string) => call('PUT', `/v1/connections/${name}/setup`, { kind: 'rest', values: { baseUrl: 'http://127.0.0.1:9', authType: 'bearer' }, secret: { token: secret } })
const names = async (path: string) => ((await call('GET', path)).body as { name: string }[]).map((x) => x.name)

beforeAll(async () => {
  p = await createPlatform({ components: [...basicLib, erp], vault })
  await p.services.admin.ensureTenant(T)
  const ir = parseWorkflowYaml('workflow: orders\nnodes:\n  start: { use: triggers/manual }\n  a: { use: code/ask-erp }\nedges:\n  - start -> a\n')
  const bundle = await p.services.deployments.createBundle(T, { workflow: 'orders', ir })
  await p.services.deployments.setLabel(T, 'orders', 'live', bundle.id)
  app = createApp(p, { apiKey: 'k' })
})
afterAll(() => p.close())

describe('removing a saved connection or trigger', () => {
  it('removes a mistyped connection with its stored secret, and keeps one a live workflow uses', async () => {
    expect((await connection('erp', 'right')).status).toBe(200)
    expect((await connection('erpp', 'typo')).status).toBe(200)
    expect(await vault.get(`ws/${T}/erpp/live`)).toBeTruthy()

    expect((await call('DELETE', '/v1/connections/erpp?env=live')).status).toBe(200)
    expect(await names('/v1/connections')).toEqual(['erp'])
    expect(await vault.get(`ws/${T}/erpp/live`)).toBeFalsy()
    expect((await call('DELETE', '/v1/connections/erpp?env=live')).status).toBe(404)

    const used = await call('DELETE', '/v1/connections/erp?env=live')
    expect(used.status).toBe(409)
    expect(used.body.error).toContain('orders')
    expect(await names('/v1/connections')).toEqual(['erp'])
    expect(await vault.get(`ws/${T}/erp/live`)).toBeTruthy()
  })

  it('removes a mistyped trigger, and one of a live workflow only after it is paused', async () => {
    await call('PUT', '/v1/sources/orders-hook', { kind: 'webhook', workflow: 'orders' })
    await call('PUT', '/v1/sources/hoook', { kind: 'webhook', workflow: 'nothing-live', signingSecret: 's3' })

    expect((await call('DELETE', '/v1/sources/hoook')).status).toBe(200)
    expect(await vault.get(`slack-signing:${T}:hoook`)).toBeFalsy()
    const used = await call('DELETE', '/v1/sources/orders-hook')
    expect(used.status).toBe(409)
    expect(used.body.error).toContain('orders')

    await call('PATCH', '/v1/sources/orders-hook', { enabled: false })
    expect((await call('DELETE', '/v1/sources/orders-hook')).status).toBe(200)
    expect(await names('/v1/sources')).toEqual([])
    expect((await call('DELETE', '/v1/sources/orders-hook')).status).toBe(404)

    const audit = await p.root.query<{ action: string }>(`select action from audit_log where action in ('connection.removed', 'source.removed') order by action`)
    expect(audit.map((x) => x.action)).toEqual(['connection.removed', 'source.removed', 'source.removed'])
  })

  it('removes the stored Gmail sign-in with the last email trigger, and keeps it while something else uses it', async () => {
    const signIn = (tenant: string) => p.services.mcp.upsertSource(tenant, { name: 'email', kind: 'gmail', transportType: 'http', url: 'https://gmail.googleapis.com/gmail/v1', allowTools: ['search_messages'], secretRef: `mcp:${tenant}:email`, token: '{"refreshToken":"stand-in"}' })
    const kept = async (tenant = T) => [!!(await vault.get(`mcp:${tenant}:email`)), !!(await p.services.mcp.getSource(tenant, 'email'))]
    const trigger = (name: string) => call('PUT', `/v1/sources/${name}`, { kind: 'email', workflow: 'nothing-live' })
    await p.services.admin.ensureTenant('other-shop')
    await signIn(T)
    await signIn('other-shop')
    await trigger('mail-a')
    await trigger('mail-b')
    await call('PATCH', '/v1/sources/mail-b', { enabled: false })

    // a paused trigger still counts, and a webhook has nothing to do with it
    await call('PUT', '/v1/sources/hook', { kind: 'webhook', workflow: 'nothing-live' })
    expect((await call('DELETE', '/v1/sources/hook')).status).toBe(200)
    expect((await call('DELETE', '/v1/sources/mail-a')).status).toBe(200)
    expect(await kept()).toEqual([true, true])
    expect((await call('DELETE', '/v1/sources/mail-b')).status).toBe(200)
    expect(await kept()).toEqual([false, false])
    expect(await kept('other-shop')).toEqual([true, true])

    // a live workflow that reads mail with the same sign-in
    await signIn(T)
    await trigger('mail-c')
    const ir = parseWorkflowYaml("workflow: reader\nnodes:\n  start: { use: triggers/manual }\n  a: { use: code/ask-erp }\nedges:\n  - start -> a\n")
    const bundle = await p.services.deployments.createBundle(T, { workflow: 'reader', ir: { ...ir, description: 'mcp.email.search_messages' } as typeof ir })
    await p.services.deployments.setLabel(T, 'reader', 'live', bundle.id)
    expect((await call('DELETE', '/v1/sources/mail-c')).status).toBe(200)
    expect(await kept()).toEqual([true, true])
  })
})

describe('saving a connection again with another address', () => {
  const save = (values: Record<string, string>, secret?: string) => call('PUT', '/v1/connections/moved/setup', { kind: 'rest', values: { authType: 'bearer', ...values }, ...(secret ? { secret: { token: secret } } : {}) })
  it('does not hand the saved secret to the new one', async () => {
    expect((await save({ baseUrl: 'https://erp.example.test/api' }, 'first')).status).toBe(200)
    expect((await save({ baseUrl: 'https://erp.example.test/api/v2' })).status).toBe(200)
    const moved = await save({ baseUrl: 'https://elsewhere.example.test' })
    expect(moved.status).toBe(400)
    expect(moved.body.error).toContain('Type the secret again')
    expect((await call('GET', '/v1/connections')).body.find((c: any) => c.name === 'moved').settings.baseUrl).toBe('https://erp.example.test/api/v2')
    expect((await save({ baseUrl: 'https://elsewhere.example.test' }, 'second')).status).toBe(200)
    await call('DELETE', '/v1/connections/moved?env=live')
  })
})
