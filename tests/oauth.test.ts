import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createHash } from 'node:crypto'
import { FixedClock, MemoryMailer, createPgliteDatabase, migrate } from '@ap/adapters'
import { AccountService, AuthError, GMAIL_READONLY_SCOPE, OAuthService, safeRedirect, type FetchLike } from '@ap/services'
import type { DatabaseRoot } from '@ap/ports'

const PW = 'correct horse battery'
let root: DatabaseRoot
let acc: AccountService
let clock: FixedClock
let calls: { url: string; init?: any }[]
let github: { id: number; email: string | null; verified: boolean; name: string }
let google: { sub: string; email: string; email_verified: boolean; name: string }
let tokenOk = true

const fake: FetchLike = async (url, init) => {
  calls.push({ url, init })
  const ok = (j: any) => ({ ok: true, status: 200, json: async () => j })
  if (url === 'https://github.test/token') return tokenOk ? ok({ access_token: 'gh-token' }) : ok({ error: 'bad_verification_code' })
  if (url === 'https://github.test/user') return ok({ id: github.id, login: 'dana-gh', name: github.name })
  if (url === 'https://github.test/emails') return ok(github.email ? [{ email: github.email, primary: true, verified: github.verified }] : [])
  if (url === 'https://google.test/token') return ok({ access_token: 'g-token', refresh_token: 'g-refresh', expires_in: 3600, scope: `openid email ${GMAIL_READONLY_SCOPE}` })
  if (url === 'https://google.test/userinfo') return ok(google)
  throw new Error('unexpected outside call ' + url)
}

let oauth: OAuthService
beforeAll(async () => {
  root = await createPgliteDatabase()
  await migrate(root)
  clock = new FixedClock(new Date('2026-11-15T10:00:00Z'))
  acc = new AccountService(root, { clock, mailer: new MemoryMailer(), cost: { N: 16, r: 8, p: 1 }, consoleUrl: 'https://jiffy.test' })
  oauth = new OAuthService(root, acc, {
    publicUrl: 'https://api.jiffy.test',
    clock,
    fetch: fake,
    providers: {
      github: { clientId: 'gh-id', clientSecret: 'gh-secret', endpoints: { authorize: 'https://github.test/authorize', token: 'https://github.test/token', user: 'https://github.test/user', emails: 'https://github.test/emails' } },
      google: { clientId: 'g-id', clientSecret: 'g-secret', endpoints: { authorize: 'https://google.test/authorize', token: 'https://google.test/token', user: 'https://google.test/userinfo' } },
    },
  })
  await acc.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
  await acc.createWorkspace({ id: 'acme', name: 'Acme' }, 'o')
})
afterAll(() => root.close())

const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    if (e instanceof AuthError) return `${e.status}:${e.code}`
    throw e
  }
  return 'ok'
}
const stateOf = (url: string) => new URL(url).searchParams.get('state')!

describe('start', () => {
  it('sends the browser to the provider with PKCE S256, a state, and our callback address', async () => {
    const { url } = await oauth.start('github', { redirect: '/workflows' })
    const u = new URL(url)
    expect(u.origin + u.pathname).toBe('https://github.test/authorize')
    expect(u.searchParams.get('client_id')).toBe('gh-id')
    expect(u.searchParams.get('redirect_uri')).toBe('https://api.jiffy.test/v1/auth/oauth/github/callback')
    expect(u.searchParams.get('code_challenge_method')).toBe('S256')
    expect(u.searchParams.get('state')!.length).toBeGreaterThan(30)
    expect(url).not.toContain('gh-secret')
  })
  it('knows which providers are on, and refuses the rest', async () => {
    expect(oauth.enabled().sort()).toEqual(['github', 'google'])
    expect(await code(oauth.start('facebook'))).toBe('404:auth')
    const off = new OAuthService(root, acc, { publicUrl: 'https://x', providers: { github: { clientId: '', clientSecret: '' } } })
    expect(off.enabled()).toEqual([])
    expect(await code(off.start('github'))).toBe('404:provider_off')
  })
  it('only lets a path on this site be the place to go afterwards', () => {
    expect(safeRedirect('/runs?x=1')).toBe('/runs?x=1')
    for (const bad of ['https://evil.test', '//evil.test', '/\\evil.test', 'javascript:alert(1)', '', undefined]) expect(safeRedirect(bad as any)).toBe('/')
  })
})

describe('callback', () => {
  it('sends the PKCE verifier that matches the challenge, and the client secret, to the token endpoint', async () => {
    calls = []
    github = { id: 1, email: 'o@a.test', verified: true, name: 'Olive' }
    const { url } = await oauth.start('github', { redirect: '/workflows' })
    const challenge = new URL(url).searchParams.get('code_challenge')!
    const s = await oauth.callback('github', { code: 'abc', state: stateOf(url) })
    const body = new URLSearchParams(calls.find((c) => c.url.endsWith('/token'))!.init.body)
    expect(body.get('grant_type')).toBe('authorization_code')
    expect(body.get('client_secret')).toBe('gh-secret')
    expect(createHash('sha256').update(body.get('code_verifier')!).digest('base64url')).toBe(challenge)
    expect(s.redirect).toBe('/workflows')
    expect(s.principal.email).toBe('o@a.test')
    expect(await acc.authenticate(s.token)).toBeTruthy()
  })

  it('links the provider account on the first sign-in, then recognises it by its id even if the email changes', async () => {
    github = { id: 1, email: 'other@elsewhere.test', verified: true, name: 'Olive' }
    const { url } = await oauth.start('github')
    expect((await oauth.callback('github', { code: 'c', state: stateOf(url) })).principal.email).toBe('o@a.test')
  })

  it('refuses a state used twice, an unknown state, an expired state, and one made for another provider', async () => {
    const { url } = await oauth.start('github')
    const st = stateOf(url)
    await oauth.callback('github', { code: 'c', state: st })
    expect(await code(oauth.callback('github', { code: 'c', state: st }))).toBe('400:bad_state')
    expect(await code(oauth.callback('github', { code: 'c', state: 'nonsense' }))).toBe('400:bad_state')
    const old = stateOf((await oauth.start('github')).url)
    clock.advance(11 * 60_000)
    expect(await code(oauth.callback('github', { code: 'c', state: old }))).toBe('400:bad_state')
    const g = stateOf((await oauth.start('google')).url)
    expect(await code(oauth.callback('github', { code: 'c', state: g }))).toBe('400:bad_state')
  })

  it('does not create accounts from nothing, and ignores unverified emails', async () => {
    github = { id: 2, email: 'stranger@x.test', verified: true, name: 'S' }
    expect(await code(oauth.callback('github', { code: 'c', state: stateOf((await oauth.start('github')).url) }))).toBe('403:no_account')
    github = { id: 3, email: 'o@a.test', verified: false, name: 'Impostor' }
    expect(await code(oauth.callback('github', { code: 'c', state: stateOf((await oauth.start('github')).url) }))).toBe('403:unverified_email')
    google = { sub: 'g1', email: 'o@a.test', email_verified: false, name: 'Impostor' }
    expect(await code(oauth.callback('google', { code: 'c', state: stateOf((await oauth.start('google')).url) }))).toBe('403:unverified_email')
  })

  it('handles a provider that refuses the code, and a cancelled sign-in', async () => {
    tokenOk = false
    expect(await code(oauth.callback('github', { code: 'bad', state: stateOf((await oauth.start('github')).url) }))).toBe('400:provider_error')
    tokenOk = true
    expect(await code(oauth.callback('github', { error: 'access_denied', state: 'x' }))).toBe('400:provider_error')
    expect(await code(oauth.callback('github', {}))).toBe('400:bad_state')
  })

  it('signs in with Google by verified email', async () => {
    google = { sub: 'g-olive', email: 'O@A.test', email_verified: true, name: 'Olive' }
    const s = await oauth.callback('google', { code: 'c', state: stateOf((await oauth.start('google')).url) })
    expect(s.principal.email).toBe('o@a.test')
  })

  it('a disabled account cannot sign in this way either', async () => {
    const id = await acc.createUser({ email: 'gone@a.test', password: PW, role: 'agency-builder' })
    google = { sub: 'g-gone', email: 'gone@a.test', email_verified: true, name: 'G' }
    await oauth.callback('google', { code: 'c', state: stateOf((await oauth.start('google')).url) })
    await acc.setUserStatus(id, 'disabled', 'o')
    expect(await code(oauth.callback('google', { code: 'c', state: stateOf((await oauth.start('google')).url) }))).toBe('403:disabled')
  })
})

describe('invitations by OAuth', () => {
  it('creates the account and the seat when the verified email matches the invitation', async () => {
    const inv = await acc.invite({ email: 'dana@acme.test', role: 'client-staff', tenantId: 'acme', by: 'o' })
    const token = inv.link.split('token=')[1]
    github = { id: 50, email: 'dana@acme.test', verified: true, name: 'Dana' }
    const s = await oauth.callback('github', { code: 'c', state: stateOf((await oauth.start('github', { invitation: token })).url) })
    expect(s.principal.memberships).toMatchObject([{ role: 'client-staff', tenantId: 'acme' }])
    expect(await acc.invitations()).toEqual([])
    // the next time no invitation is needed
    expect((await oauth.callback('github', { code: 'c', state: stateOf((await oauth.start('github')).url) })).principal.email).toBe('dana@acme.test')
  })

  it('gives someone who already signs in this way the seat in a second workspace', async () => {
    await acc.createWorkspace({ id: 'beta', name: 'Beta' }, 'o')
    const signIn = async (link?: string) => oauth.callback('github', { code: 'c', state: stateOf((await oauth.start('github', link ? { invitation: link.split('token=')[1] } : {})).url) })
    github = { id: 60, email: 'gia@acme.test', verified: true, name: 'Gia' }
    await signIn((await acc.invite({ email: 'gia@acme.test', role: 'client-staff', tenantId: 'acme', by: 'o' })).link)
    const second = (await acc.invite({ email: 'gia@acme.test', role: 'client-staff', tenantId: 'beta', by: 'o' })).link
    const s = await signIn(second)
    expect(s.principal.memberships.map((m) => m.tenantId).sort()).toEqual(['acme', 'beta'])
    expect((await acc.invitations()).map((i) => i.email)).not.toContain('gia@acme.test')
    // the used link still signs them in, and someone else's link gives them nothing
    expect((await signIn(second)).principal.email).toBe('gia@acme.test')
    const other = (await acc.invite({ email: 'hal@acme.test', role: 'client-staff', tenantId: 'beta', by: 'o' })).link
    expect(await code(signIn(other))).toBe('403:wrong_email')
  })

  it('refuses when the provider email differs from the invited one', async () => {
    const inv = await acc.invite({ email: 'eve@acme.test', role: 'client-staff', tenantId: 'acme', by: 'o' })
    github = { id: 51, email: 'mallory@x.test', verified: true, name: 'M' }
    const token = inv.link.split('token=')[1]
    expect(await code(oauth.callback('github', { code: 'c', state: stateOf((await oauth.start('github', { invitation: token })).url) }))).toBe('403:wrong_email')
    expect((await acc.invitations()).map((i) => i.email)).toContain('eve@acme.test') // still pending
  })
})

describe('Google email OAuth connect', () => {
  it('requests gmail.readonly + offline refresh token and returns tenant + tokens on callback', async () => {
    google = { sub: 'g-mail', email: 'Inbox@Acme.test', email_verified: true, name: 'Inbox' }
    const { url } = await oauth.startEmailConnect('acme', { redirect: '/connections' })
    const u = new URL(url)
    expect(u.searchParams.get('redirect_uri')).toBe('https://api.jiffy.test/v1/oauth/google/email/callback')
    expect(u.searchParams.get('scope')).toContain(GMAIL_READONLY_SCOPE)
    expect(u.searchParams.get('access_type')).toBe('offline')
    expect(u.searchParams.get('prompt')).toBe('consent')
    expect(u.searchParams.get('code_challenge_method')).toBe('S256')

    const st = stateOf(url)
    const res = await oauth.callbackEmailConnect({ code: 'mail-code', state: st })
    expect(res.tenantId).toBe('acme')
    expect(res.redirect).toBe('/connections')
    expect(res.email).toBe('inbox@acme.test')
    expect(res.tokens).toMatchObject({ accessToken: 'g-token', refreshToken: 'g-refresh', expiresIn: 3600 })

    // Single-use state cannot be replayed
    expect(await code(oauth.callbackEmailConnect({ code: 'mail-code', state: st }))).toBe('400:bad_state')
  })
})
