import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, newDesktopSecret, DESKTOP_SECRET_HEADER, type ConsoleContext } from '../src/index.ts'

const PORT = 8841
const HOST = `127.0.0.1:${PORT}`
const ORIGIN = `http://${HOST}`
let c: ConsoleContext
let scratch: string
let desktop: ReturnType<typeof createConsoleApp>
let plain: ReturnType<typeof createConsoleApp>
const secret = newDesktopSecret()

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'jiffy-desk-'))
  c = await createConsoleContext({ repoRoot: scratch, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH } })
  const owner = await ensureFirstOwner(c, { desktop: true })
  desktop = createConsoleApp(c, { desktop: { secret, port: PORT, ownerEmail: owner.email } })
  plain = createConsoleApp(c)
}, 60000)
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true })
})

const session = (app: ReturnType<typeof createConsoleApp>, headers: Record<string, string>) => app.request('/desktop/session', { method: 'POST', headers })

describe('desktop mode sign-in', () => {
  it('does not write the first password to a file', () => {
    expect(existsSync(join(scratch, 'data', 'first-login.txt'))).toBe(false)
  })

  it('gives a session for the owner to the shell that shows the launch secret', async () => {
    const r = await session(desktop, { host: HOST, [DESKTOP_SECRET_HEADER]: secret })
    expect(r.status).toBe(200)
    const { token } = await r.json()
    expect(token).toMatch(/^jfs_/)
    const me = await desktop.request('/v1/auth/me', { headers: { host: HOST, authorization: `Bearer ${token}` } })
    expect((await me.json()).user.email).toBe('owner@codehands.local')
  })

  it('refuses a missing or wrong secret', async () => {
    expect((await session(desktop, { host: HOST })).status).toBe(403)
    expect((await session(desktop, { host: HOST, [DESKTOP_SECRET_HEADER]: secret.slice(0, -1) + 'x' })).status).toBe(403)
  })

  it('does not exist unless the shell turned desktop mode on', async () => {
    const r = await session(plain, { [DESKTOP_SECRET_HEADER]: secret })
    expect(r.status).toBe(404)
    // the normal sign-in still needs a password
    const login = await plain.request('/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'owner@codehands.local', password: 'wrong wrong wrong' }) })
    expect(login.status).toBe(401)
    const me = await plain.request('/v1/auth/me')
    expect(me.status).toBe(401)
  })
})

describe('desktop mode guard', () => {
  const get = (headers: Record<string, string>, path = '/healthz') => desktop.request(path, { headers })

  it('answers only at its exact address', async () => {
    expect((await get({ host: HOST })).status).toBe(200)
    expect((await get({ host: `localhost:${PORT}` })).status).toBe(403)
    expect((await get({ host: `127.0.0.1:${PORT + 1}` })).status).toBe(403)
    expect((await get({ host: 'rebind.example.com' })).status).toBe(403)
    expect((await get({})).status).toBe(403)
  })

  it('refuses other origins and other sites, for reads too', async () => {
    expect((await get({ host: HOST, origin: 'https://evil.example' })).status).toBe(403)
    expect((await get({ host: HOST, origin: `http://127.0.0.1:9999` })).status).toBe(403)
    expect((await get({ host: HOST, 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await get({ host: HOST, 'sec-fetch-site': 'same-site' })).status).toBe(403)
    expect((await get({ host: HOST, 'sec-fetch-site': 'same-origin', origin: ORIGIN })).status).toBe(200)
  })

  it('refuses a write that does not say where it comes from, and any preflight', async () => {
    const post = (headers: Record<string, string>) => desktop.request('/v1/auth/logout', { method: 'POST', headers })
    expect((await post({ host: HOST })).status).toBe(403)
    expect((await post({ host: HOST, origin: 'https://evil.example' })).status).toBe(403)
    const pre = await desktop.request('/v1/auth/login', { method: 'OPTIONS', headers: { host: HOST, origin: 'https://evil.example', 'access-control-request-method': 'POST' } })
    expect(pre.status).toBe(403)
    expect(pre.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('lets the browser come back from Google, on that one path only', async () => {
    const back = await get({ host: HOST, 'sec-fetch-site': 'cross-site' }, '/v1/oauth/google/email/callback?state=x&code=y')
    expect(back.status).toBe(200)
    expect(back.headers.get('content-type')).toContain('text/html')
    expect(back.headers.get('location')).toBeNull()
    expect((await get({ host: HOST, 'sec-fetch-site': 'cross-site' }, '/v1/oauth/google/email/start')).status).toBe(403)
    expect((await get({ host: 'rebind.example.com', 'sec-fetch-site': 'cross-site' }, '/v1/oauth/google/email/callback?state=x')).status).toBe(403)
    expect((await get({ host: HOST, origin: 'https://evil.example' }, '/v1/oauth/google/email/callback?state=x')).status).toBe(403)
  })

  it('never adds CORS headers', async () => {
    const r = await get({ host: HOST, origin: ORIGIN })
    expect([...r.headers.keys()].filter((k) => k.startsWith('access-control'))).toEqual([])
  })
})
