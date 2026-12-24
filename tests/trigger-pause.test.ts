import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, type Platform } from '@ap/control-api'
import { basicLib, deploy, miniPlatform } from './helpers.ts'

const WF = `
workflow: double-it
nodes:
  start: { use: triggers/manual }
  twice: { use: code/double, in: { n: $.trigger.n } }
edges:
  - start -> twice
`
let p: Platform
let app: ReturnType<typeof createApp>
const as = (role: string) => ({ authorization: 'Bearer k-test', 'x-tenant-id': 't1', 'x-role': role })
const call = (method: string, path: string, role: string, body?: unknown) =>
  app.request(path, { method, headers: { 'content-type': 'application/json', ...as(role) }, ...(body ? { body: JSON.stringify(body) } : {}) })

beforeAll(async () => {
  p = await miniPlatform(basicLib)
  await deploy(p, WF)
  app = createApp(p, { apiKey: 'k-test' })
  expect((await call('PUT', '/v1/sources/orders', 'agency-owner', { kind: 'webhook', workflow: 'double-it' })).status).toBe(200)
})
afterAll(() => p.close())

describe('a trigger can be paused and resumed', () => {
  it('starts nothing while paused and starts runs again after resume, with both moves recorded', async () => {
    expect((await call('PATCH', '/v1/sources/orders', 'agency-builder', { enabled: false })).status).toBe(200)
    expect((await p.services.ingress.sources('t1'))[0]).toMatchObject({ name: 'orders', enabled: false })
    expect((await call('POST', '/v1/ingress/orders', 'agency-owner', { n: 2 })).status).toBe(404)

    // saving the trigger again does not switch it back on
    await call('PUT', '/v1/sources/orders', 'agency-owner', { kind: 'webhook', workflow: 'double-it' })
    expect((await p.services.ingress.sources('t1'))[0]).toMatchObject({ enabled: false })

    expect((await call('PATCH', '/v1/sources/orders', 'agency-owner', { enabled: true })).status).toBe(200)
    expect((await call('POST', '/v1/ingress/orders', 'agency-owner', { n: 2 })).status).toBe(202)

    const rows = await p.root.query<{ action: string; target: string }>(`select action, target from audit_log where action like 'source.%' order by at`)
    expect(rows).toEqual([{ action: 'source.paused', target: 'orders' }, { action: 'source.resumed', target: 'orders' }])
  })

  it('is for people who set connections up, and says so for a name that does not exist', async () => {
    for (const role of ['client-staff', 'client-admin']) expect((await call('PATCH', '/v1/sources/orders', role, { enabled: false })).status, role).toBe(403)
    expect((await call('PATCH', '/v1/sources/nothing', 'agency-owner', { enabled: false })).status).toBe(404)
    expect((await p.services.ingress.sources('t1'))[0]).toMatchObject({ enabled: true })
  })
})
