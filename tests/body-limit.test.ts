import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createPlatform, registerRoutes, type Platform } from '@ap/control-api'

const MB = 1024 * 1024
let p: Platform
let app: ReturnType<typeof createApp>

beforeAll(async () => {
  p = await createPlatform()
  await p.services.admin.ensureTenant('acme')
  app = createApp(p, { apiKey: 'k-test' })
})
afterAll(() => p.close())

const body = (size: number) => JSON.stringify({ email: 'a@b.test', password: 'x', pad: 'x'.repeat(size) })
/** The same bytes without saying how many there are, as a chunked upload does. */
const chunked = (text: string) => new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close() } })
const post = (path: string, payload: string | ReadableStream, headers: Record<string, string> = {}) =>
  app.request(path, { method: 'POST', body: payload, headers: { 'content-type': 'application/json', ...headers }, duplex: 'half' } as RequestInit)
const signedIn = { authorization: 'Bearer k-test', 'x-tenant-id': 'acme', 'x-role': 'agency-owner' }

describe('request body limits', () => {
  it('a route anyone can call takes at most 1 MB, whether or not the length is announced', async () => {
    for (const path of ['/v1/auth/login', '/v1/auth/setup', '/v1/ingress/slack/acme/inbox']) {
      const big = body(2 * MB)
      expect((await post(path, big, { 'content-length': String(big.length) })).status, path).toBe(413)
      expect((await post(path, chunked(big))).status, path).toBe(413)
    }
    expect((await post('/v1/auth/login', body(1000))).status).toBe(401)
  })

  it('a signed-in caller may send more, up to 25 MB', async () => {
    expect((await post('/v1/workflows/validate', body(2 * MB), signedIn)).status).not.toBe(413)
    const huge = body(26 * MB)
    expect((await post('/v1/workflows/validate', huge, { ...signedIn, 'content-length': String(huge.length) })).status).toBe(413)
  })

  it('the console routes under /api have the same limit, and turn away an unknown caller first', async () => {
    // a route needs a gate, as the console's own routes have; this one is only for the test
    registerRoutes({ 'POST /api/size': { perm: 'builder.use' } })
    const withApi = createApp(p, { apiKey: 'k-test', mount: (a) => void a.post('/api/size', async (c) => c.json({ bytes: (await c.req.text()).length })) })
    const send = (payload: string | ReadableStream, headers: Record<string, string> = {}) =>
      withApi.request('/api/size', { method: 'POST', body: payload, headers: { 'content-type': 'application/json', ...headers }, duplex: 'half' } as RequestInit)
    expect((await send(body(2 * MB))).status).toBe(401)
    expect((await send(body(2 * MB), signedIn)).status).toBe(200)
    const huge = body(26 * MB)
    expect((await send(huge, { ...signedIn, 'content-length': String(huge.length) })).status).toBe(413)
    expect((await send(chunked(huge), signedIn)).status).toBe(413)
  })

  it('an unknown caller is turned away from the other routes before the body matters', async () => {
    expect((await post('/v1/workflows/validate', body(2 * MB))).status).toBe(401)
  })
})
