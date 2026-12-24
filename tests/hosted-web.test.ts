import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import { createHostedApp } from '../apps/cli/src/web.ts'

/** What `ops api` serves behind the ingress: the API, and the built console so that a reviewer has a page to sign in on. */
let p: Platform
let dist: string
const EMAIL = 'reviewer@example.test'
const PASSWORD = 'a long test passphrase'

beforeAll(async () => {
  dist = mkdtempSync(join(tmpdir(), 'ch-web-'))
  mkdirSync(join(dist, 'assets'))
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>console page</title>')
  writeFileSync(join(dist, 'assets', 'app.js'), 'console.log(1)')
  p = await createPlatform({ consoleUrl: 'https://app.example.test', publicUrl: 'https://app.example.test' })
  await p.services.admin.ensureTenant('t1')
  await p.accounts.createUser({ email: EMAIL, password: PASSWORD, role: 'agency-owner' })
})
afterAll(async () => {
  await p.close()
  rmSync(dist, { recursive: true, force: true })
})

describe('the hosted app', () => {
  it('serves the console page and its files, and keeps the API behind sign-in', async () => {
    const app = createHostedApp(p, dist)
    expect(await (await app.request('/')).text()).toContain('console page')
    expect(await (await app.request('/assets/app.js')).text()).toBe('console.log(1)')
    expect((await app.request('/v1/reviews')).status).toBe(401)
    // Home leaves the builder parts out on a 4xx from these, so they must be refused, not served the page
    for (const path of ['/api/about', '/api/ai', '/api/interviews', '/api/clients', '/v1/nothing-here']) expect((await app.request(path)).status, path).toBe(404)
  })

  it('sends the page files small and lets the browser keep them, but always asks again for the page', async () => {
    const code = 'console.log("the console");'.repeat(400)
    writeFileSync(join(dist, 'assets', 'big-abc123.js'), code)
    const app = createHostedApp(p, dist)
    const r = await app.request('/assets/big-abc123.js', { headers: { 'accept-encoding': 'gzip' } })
    expect(r.headers.get('content-encoding')).toBe('gzip')
    expect(r.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    const sent = Buffer.from(await r.arrayBuffer())
    expect(sent.length).toBeLessThan(code.length / 10)
    expect(gunzipSync(sent).toString()).toBe(code)
    // a browser that cannot unpack gets it plain
    expect(await (await app.request('/assets/big-abc123.js')).text()).toBe(code)
    for (const path of ['/', '/index.html', '/accept-invite']) expect((await app.request(path)).headers.get('cache-control'), path).toBe('no-cache')
    // a file of an older version is missing, not the page under its name
    const gone = await app.request('/assets/big-old999.js')
    expect(gone.status).toBe(404)
    expect(gone.headers.get('cache-control') ?? '').not.toContain('immutable')
  })

  it('lets a signed-in browser write, when the ingress ends TLS and the app itself sees plain http', async () => {
    const app = createHostedApp(p, dist)
    const login = await app.request('http://app.example.test/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: EMAIL, password: PASSWORD }) })
    expect(login.status).toBe(200)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    const out = (origin: string) => app.request('http://app.example.test/v1/auth/logout', { method: 'POST', headers: { cookie, origin } })
    expect((await out('https://elsewhere.example.test')).status).toBe(403)
    expect((await out('https://app.example.test')).status).toBe(200)
  })

  it('says it has no builder, so the console page calls none of the builder routes; the console app says it has', async () => {
    const login = async (app: ReturnType<typeof createHostedApp>, url: string) => {
      const r = await app.request(`${url}/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: EMAIL, password: PASSWORD }) })
      return { cookie: r.headers.get('set-cookie')!.split(';')[0]!, 'x-tenant-id': 't1' }
    }
    const builder = async (app: ReturnType<typeof createHostedApp>) => ((await (await app.request('http://app.example.test/v1/features', { headers: await login(app, 'http://app.example.test') })).json()) as { builder: boolean }).builder
    expect(await builder(createHostedApp(p, dist))).toBe(false)
    expect(await builder(createApp(p, { mount: () => {} }))).toBe(true)
    // the console asks this before a workspace is picked, also on a fresh server that has none yet
    const app = createHostedApp(p, dist)
    const { cookie } = await login(app, 'http://app.example.test')
    expect((await app.request('http://app.example.test/v1/features', { headers: { cookie } })).status).toBe(200)
  })

  it('answers with the API alone when the console was not built', async () => {
    const app = createHostedApp(p, join(dist, 'not-there'))
    expect((await app.request('/healthz')).status).toBe(200)
    expect((await app.request('/')).status).toBe(404)
  })

  it('treats a blank AP_CONSOLE_URL in .env as not set', async () => {
    const q = await createPlatform({ env: { AP_CONSOLE_URL: '', AP_PUBLIC_URL: 'https://app.example.test' } })
    try {
      expect(q.consoleUrl).toBe('https://app.example.test')
      expect((await createHostedApp(q, dist).request('/')).status).toBe(200)
    } finally {
      await q.close()
    }
  })
})
