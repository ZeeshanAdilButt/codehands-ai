import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, type Platform } from '@ap/control-api'
import { maskSecrets } from '@ap/adapters'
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
const owner = { authorization: 'Bearer k-test', 'x-tenant-id': 't1', 'x-role': 'agency-owner' }
const call = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
  app.request(path, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) })

beforeAll(async () => {
  p = await miniPlatform(basicLib)
  await p.services.admin.ensureTenant('t2')
  await deploy(p, WF)
  app = createApp(p, { apiKey: 'k-test' })
  for (const name of ['orders', 'other']) expect((await call('PUT', `/v1/sources/${name}`, owner, { kind: 'webhook', workflow: 'double-it' })).status).toBe(200)
})
afterAll(() => p.close())

describe('a webhook sender has a token for one source', () => {
  it('starts that source and nothing else', async () => {
    const made = await call('POST', '/v1/sources/orders/token', owner)
    expect(made.status).toBe(201)
    const { token } = (await made.json()) as { token: string }
    const sender = { authorization: `Bearer ${token}`, 'x-tenant-id': 't1', 'x-role': 'agency-owner' }

    expect((await call('POST', '/v1/ingress/orders', sender, { n: 2 })).status).toBe(202)
    expect((await call('POST', '/v1/ingress/%E0', sender, { n: 2 })).status).toBeLessThan(500)
    // another source, another workspace, any other route, and a role it asks for: all refused
    expect((await call('POST', '/v1/ingress/other', sender, { n: 2 })).status).toBe(401)
    expect((await call('POST', '/v1/ingress/orders', { ...sender, 'x-tenant-id': 't2' }, { n: 2 })).status).toBe(401)
    for (const path of ['/v1/runs', '/v1/users', '/v1/sources']) expect((await call('GET', path, sender)).status, path).toBe(401)

    // saving the source again keeps the token; nothing answers with it or stores it
    await call('PUT', '/v1/sources/orders', owner, { kind: 'webhook', workflow: 'double-it' })
    expect((await call('POST', '/v1/ingress/orders', sender, { n: 3 })).status).toBe(202)
    expect(JSON.stringify(await (await call('GET', '/v1/sources', owner)).json())).not.toContain(token)
    expect(JSON.stringify(await p.root.query('select * from ingress_sources'))).not.toContain(token)
    expect(maskSecrets(`refused ${token}`)).not.toContain(token)

    // a new one replaces it, and it can be taken away
    const next = ((await (await call('POST', '/v1/sources/orders/token', owner)).json()) as { token: string }).token
    expect((await call('POST', '/v1/ingress/orders', sender, { n: 4 })).status).toBe(401)
    expect((await call('DELETE', '/v1/sources/orders/token', owner)).status).toBe(200)
    expect((await call('POST', '/v1/ingress/orders', { ...sender, authorization: `Bearer ${next}` }, { n: 5 })).status).toBe(401)
  })

  it('starts one run for a delivery sent twice with the same idempotency-key', async () => {
    const { token } = (await (await call('POST', '/v1/sources/orders/token', owner)).json()) as { token: string }
    const sender = { authorization: `Bearer ${token}`, 'x-tenant-id': 't1', 'idempotency-key': 'delivery-1' }
    const runs = async () => (await p.root.query('select count(*)::int as n from runs'))[0].n
    const before = await runs()
    for (let i = 0; i < 2; i++) expect((await call('POST', '/v1/ingress/orders', sender, { n: 9 })).status).toBeLessThan(300)
    expect((await runs()) - before).toBe(1)
  })

  it('refuses a body that is not JSON and starts nothing, but takes an empty one', async () => {
    const send = (body: string) => app.request('/v1/ingress/orders', { method: 'POST', headers: { ...owner, 'content-type': 'application/x-www-form-urlencoded' }, body })
    const runs = async () => (await p.root.query('select count(*)::int as n from runs'))[0].n
    const before = await runs()
    for (const bad of ['order=1', '{"n":3,']) expect((await send(bad)).status, bad).toBe(400)
    expect(await runs()).toBe(before)
    expect((await send('')).status).toBe(202)
  })

  it('only the people who set up sources can make one', async () => {
    expect((await call('POST', '/v1/sources/orders/token', { ...owner, 'x-role': 'client-admin' })).status).toBe(403)
    expect((await call('POST', '/v1/sources/nothing/token', owner)).status).toBe(404)
  })

  it('starts nothing while the workspace is suspended, and neither does the machine key or Slack', async () => {
    const { token } = (await (await call('POST', '/v1/sources/orders/token', owner)).json()) as { token: string }
    const sender = { authorization: `Bearer ${token}`, 'x-tenant-id': 't1' }
    const runs = async () => (await p.root.query('select count(*)::int as n from runs'))[0].n
    const before = await runs()
    await p.root.query(`update tenants set status = 'suspended' where id = 't1'`)
    try {
      for (const who of [sender, owner]) {
        const res = await call('POST', '/v1/ingress/orders', who, { n: 77 })
        expect(res.status).toBe(403)
        expect(await res.json()).toMatchObject({ error: 'this workspace is suspended' })
      }
      await expect(p.services.ingress.slackEvent('t1', 'orders', { type: 'event_callback', event_id: 'E1', event: { type: 'message', text: 'hi' } })).rejects.toThrow('suspended')
      expect(await runs()).toBe(before)
    } finally {
      await p.root.query(`update tenants set status = 'active' where id = 't1'`)
    }
    expect((await call('POST', '/v1/ingress/orders', sender, { n: 77 })).status).toBe(202)
  })
})
