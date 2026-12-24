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
})
