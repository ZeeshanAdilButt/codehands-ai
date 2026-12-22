import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { FakeMailbox } from '@ap/adapters'
import { createApp, createPlatform, loadEmails, seedOrderIntake, type Platform } from '@ap/control-api'

const T = 'demo-shop'
let p: Platform
let app: ReturnType<typeof createApp>
const call = async (method: string, path: string, body?: unknown, role = 'owner') => {
  const res = await app.request(path, { method, headers: { authorization: 'Bearer k', 'x-tenant-id': T, 'x-role': role, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

beforeAll(async () => {
  p = await createPlatform()
  await seedOrderIntake(p, T)
  app = createApp(p, { apiKey: 'k' })
  const mb = new FakeMailbox()
  mb.deliver(...loadEmails().slice(0, 2))
  await p.services.ingress.pollMailbox(T, 'orders-mailbox', mb)
  await p.worker.drain()
})
afterAll(() => p.close())

describe('the endpoints the extra screens need', () => {
  it('box drawer: runs of one box', async () => {
    const r = await call('GET', '/v1/workflows/order-intake/boxes/read/runs?limit=10')
    expect(r.status).toBe(200)
    expect(r.body.length).toBeGreaterThanOrEqual(2)
    expect(r.body[0]).toMatchObject({ status: 'ok', model: 'fake-reader' })
  })

  it('where a component is used', async () => {
    const r = await call('GET', '/v1/components/agents/read-order/usage')
    expect(r.body).toEqual([expect.objectContaining({ workflow: 'order-intake', label: 'live', nodeIds: ['read'] })])
    expect((await call('GET', '/v1/components/agents/not-used/usage')).body).toEqual([])
  })

  it('version compare shows changed boxes, settings and prompt texts', async () => {
    const live = (await p.services.deployments.labels(T, 'order-intake')).live.bundleId
    const v = await p.services.prompts.addVersion(T, 'read-order.main', 'A different prompt for {{text}}', { by: 'x' })
    const next = await p.services.deployments.retune(T, live, { prompts: { 'read-order.main': v.id }, nodeConfig: { read: { tries: 5 } } })
    const r = await call('GET', `/v1/workflows/order-intake/compare?from=${live}&to=${next.id}`)
    expect(r.status).toBe(200)
    expect(r.body.nodeConfig).toEqual([{ nodeId: 'read', from: {}, to: { tries: 5 } }])
    expect(r.body.prompts[0]).toMatchObject({ key: 'read-order.main', from: { version: 1 }, to: { version: 2, text: expect.stringContaining('different prompt') } })
    expect(r.body.nodes.changed).toEqual([])
    expect((await call('GET', `/v1/workflows/order-intake/compare?from=${live}`)).status).toBe(400)
    expect((await call('GET', `/v1/workflows/other/compare?from=${live}&to=${next.id}`)).status).toBe(409)
  })

  it('review detail and the feedback people leave', async () => {
    const [open] = (await call('GET', '/v1/reviews')).body
    const detail = await call('GET', `/v1/reviews/${open.id}`)
    expect(detail.body).toMatchObject({ id: open.id, status: 'asked', runStatus: 'waiting', options: ['approved', 'rejected'] })
    await call('POST', `/v1/reviews/${open.id}/answer`, { decision: 'approved', changes: { lines: open.data.lines.filter((l: any) => l.found) } })
    await p.worker.drain()
    const fb = await call('GET', '/v1/feedback')
    expect(fb.body[0]).toMatchObject({ reviewId: open.id, nodeId: 'desk' })
    expect((await call('GET', '/v1/reviews/nope')).status).toBe(404)
  })

  it('sources: define and list what starts runs', async () => {
    expect((await call('PUT', '/v1/sources/orders-web', { kind: 'webhook', workflow: 'order-intake' }, 'client-staff')).status).toBe(403)
    expect((await call('PUT', '/v1/sources/orders-web', { kind: 'webhook', workflow: 'order-intake' })).status).toBe(200)
    expect((await call('GET', '/v1/sources')).body.map((s: any) => s.name)).toEqual(['orders-mailbox', 'orders-web'])
  })
})
