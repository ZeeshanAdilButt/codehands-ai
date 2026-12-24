import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createPlatform, type Platform } from '@ap/control-api'

/** A sign-in that was started in one browser must not be finished in another. The provider is a stand-in. */
let p: Platform
let app: ReturnType<typeof createApp>
const reply = (body: unknown) => ({ ok: true, status: 200, json: async () => body })

beforeAll(async () => {
  p = await createPlatform({
    env: { AP_GITHUB_CLIENT_ID: 'gh', AP_GITHUB_CLIENT_SECRET: 'x', AP_GOOGLE_CLIENT_ID: 'g', AP_GOOGLE_CLIENT_SECRET: 'x' },
    consoleUrl: 'https://app.example.test',
    publicUrl: 'https://app.example.test',
    accountCost: { N: 16, r: 8, p: 1 },
    oauthFetch: async (url) => {
      if (url.includes('access_token') || url.includes('/token')) return reply({ access_token: 't' })
      if (url.endsWith('/emails')) return reply([{ email: 'o@example.test', primary: true, verified: true }])
      return reply({ id: 1, sub: '1', email: 'o@example.test', email_verified: true, name: 'O' })
    },
  })
  await p.accounts.createUser({ email: 'o@example.test', password: 'correct horse battery', role: 'agency-owner' })
  await p.services.admin.ensureTenant('acme')
  app = createApp(p, { apiKey: 'k-test' })
})
afterAll(() => p.close())

const start = async (path: string, headers: Record<string, string> = {}) => {
  const r = await app.request(path, { headers })
  const cookie = r.headers.get('set-cookie') ?? ''
  return { state: new URL(r.headers.get('location')!).searchParams.get('state')!, cookie: cookie.split(';')[0]!, attributes: cookie }
}
const callback = (path: string, state: string, cookie?: string) => app.request(`${path}?code=c&state=${state}`, { headers: cookie ? { cookie } : {} })

describe('OAuth is finished only by the browser that started it', () => {
  it('sign-in: without the cookie, or with another start`s cookie, nobody is signed in', async () => {
    const mine = await start('/v1/auth/oauth/github/start')
    const theirs = await start('/v1/auth/oauth/github/start')
    expect(mine.attributes).toMatch(/HttpOnly/i)
    expect(mine.attributes).toMatch(/SameSite=Lax/i)
    expect(mine.attributes).toMatch(/Secure/i)
    for (const cookie of [undefined, theirs.cookie]) {
      const r = await callback('/v1/auth/oauth/github/callback', mine.state, cookie)
      expect(r.headers.get('location')).toContain('/login?oauth_error=')
      expect(r.headers.get('set-cookie') ?? '').not.toContain('jiffy_session=')
    }
    const ok = await callback('/v1/auth/oauth/github/callback', mine.state, mine.cookie)
    expect(ok.headers.get('set-cookie')).toContain('jiffy_session=')
  })

  it('connecting a Gmail account: the same', async () => {
    const s = await start('/v1/oauth/google/email/start', { authorization: 'Bearer k-test', 'x-tenant-id': 'acme', 'x-role': 'agency-owner' })
    const r = await callback('/v1/oauth/google/email/callback', s.state)
    expect(r.headers.get('location')).toMatch(/\/\?oauth_error=[^#]+#\/connections$/)
    expect(await p.services.mcp.listSources('acme')).toEqual([])
  })
})
