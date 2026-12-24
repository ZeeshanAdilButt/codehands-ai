import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FileVault } from '@ap/adapters'
import { createApp, createPlatform, type Platform } from '@ap/control-api'

/** Connecting a Gmail account: where the browser ends up. Google is a stand-in. */
let p: Platform
let dir: string
const reply = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
const owner = { authorization: 'Bearer k-test', 'x-tenant-id': 'acme', 'x-role': 'agency-owner' }

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ch-gmail-'))
  p = await createPlatform({
    env: { AP_GOOGLE_CLIENT_ID: 'g', AP_GOOGLE_CLIENT_SECRET: 'x' },
    consoleUrl: 'https://app.example.test',
    publicUrl: 'https://app.example.test',
    vault: new FileVault({ file: join(dir, 'vault.enc.json'), passphrase: 'a test passphrase for the vault' }),
    oauthFetch: async (url) => (url.includes('/token') ? reply({ access_token: 't', refresh_token: 'r' }) : reply({ sub: '1', email: 'orders@example.test', email_verified: true })),
  })
  await p.services.admin.ensureTenant('acme')
})
afterAll(async () => {
  await p.close()
  rmSync(dir, { recursive: true, force: true })
})

/** What the screen does: asks for Google's address as JSON, with the workspace header, then goes there. */
async function start(app: ReturnType<typeof createApp>) {
  const r = await app.request(`/v1/oauth/google/email/start?format=json&redirect=${encodeURIComponent('/#/connections')}`, { headers: owner })
  expect(r.status).toBe(200)
  const url = new URL(((await r.json()) as { url: string }).url)
  return { state: url.searchParams.get('state')!, cookie: (r.headers.get('set-cookie') ?? '').split(';')[0]! }
}

describe('connecting Gmail', () => {
  it('comes back to the Connections screen, connected or with the reason it failed', async () => {
    const app = createApp(p, { apiKey: 'k-test' })
    const s = await start(app)
    const done = await app.request(`/v1/oauth/google/email/callback?code=c&state=${s.state}`, { headers: { cookie: s.cookie } })
    expect(done.headers.get('location')).toBe('https://app.example.test/#/connections')
    expect((await p.services.mcp.listSources('acme')).map((x) => x.name)).toEqual(['email'])

    const failed = await app.request('/v1/oauth/google/email/callback?error=access_denied&state=x', { headers: { cookie: 'jiffy_oauth=x' } })
    expect(failed.headers.get('location')).toMatch(/^https:\/\/app\.example\.test\/\?oauth_error=[^#]+#\/connections$/)
  })

  it('in the desktop app finishes in the system browser, which has no cookie, on a page of its own', async () => {
    const app = createApp(p, { apiKey: 'k-test', oauthDonePage: true })
    await p.services.mcp.removeSource('acme', 'email')
    const s = await start(app)
    const done = await app.request(`/v1/oauth/google/email/callback?code=c&state=${s.state}`)
    expect(done.status).toBe(200)
    expect(done.headers.get('content-type')).toContain('text/html')
    expect(await done.text()).toContain('Gmail is connected')
    expect((await p.services.mcp.listSources('acme')).map((x) => x.name)).toEqual(['email'])

    // the state works once, and nothing that was sent is put into the page as markup
    const again = await app.request(`/v1/oauth/google/email/callback?code=%3Cscript%3E&state=${s.state}`)
    const page = await again.text()
    expect(page).toContain('Gmail was not connected')
    expect(page).not.toContain('<script')
  })

  it('says Gmail cannot be connected when the server has no Google client', async () => {
    const q = await createPlatform({ env: {} })
    try {
      await q.services.admin.ensureTenant('acme')
      const r = await createApp(q, { apiKey: 'k-test' }).request('/v1/features', { headers: owner })
      expect(await r.json()).toMatchObject({ storeSecrets: false, gmail: { available: false, reason: expect.stringContaining('AP_GOOGLE_CLIENT_ID') } })
    } finally {
      await q.close()
    }
  })
})
