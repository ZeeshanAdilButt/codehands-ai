import type { Context, Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { z } from 'zod'
import { AuthError, canGrant, isAgencyRole, ROLES, safeEqual, SecondStepNeeded, type AccountService, type OAuthService, type Role, type SessionStart } from '@ap/services'
import { SESSION_COOKIE } from './auth.ts'
import { HttpError, type Env } from './context.ts'
import { APP_VERSION } from './version.ts'

export interface AccountRouteOptions {
  accounts: AccountService
  oauth?: OAuthService
  /** Where the console lives; the browser is sent here after OAuth. */
  consoleUrl: string
  /** When set, first-run setup needs this value (so nobody else can claim a new installation). */
  setupToken?: string
  cookieSecure?: boolean
  /** Runs after a guest came in, without making them wait: keeps the sample data recent. */
  onGuest?: () => Promise<void>
  /** Other addresses the sign-in page may be served from (`AP_CORS_ORIGINS`). */
  trustedOrigins?: string[]
}

const Email = z.string().min(3).max(254)
const RoleName = z.enum(ROLES)

/** Seats a caller may administer: everything, or only the workspaces where they are client admin. */
function scopeOf(c: Context<Env>): 'all' | string[] {
  const caller = c.get('caller')
  if (caller.kind === 'service' || caller.memberships.some((m) => m.role === 'agency-owner')) return 'all'
  return caller.memberships.filter((m) => m.role === 'client-admin' && m.tenantId).map((m) => m.tenantId!)
}

const inScope = (scope: 'all' | string[], tenantId: string | null) => scope === 'all' || (tenantId !== null && scope.includes(tenantId))

/** This machine, and the private networks a proxy next to the server (Caddy in docker compose) connects from. */
const NEARBY = /^(::1$|f[cd][0-9a-f]{2}:|(::ffff:)?(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.))/i

/**
 * The address a request comes from, for the sign-in limits and the session list. Anyone can write `x-forwarded-for`,
 * so it is believed only from a proxy next to the server, and then only its last entry: the one that proxy added.
 */
export function clientAddress(c: Context<Env>): string | undefined {
  const peer = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress
  const forwarded = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim()
  return forwarded && (!peer || NEARBY.test(peer)) ? forwarded : peer
}

/**
 * The state of an OAuth round trip is also kept in a short-lived cookie, and the way back is accepted only with it.
 * Otherwise a person who starts a sign-in could hand the return address to somebody else and have their browser
 * finish it. Lax, not Strict: the browser arrives back from the provider's site.
 */
const STATE_COOKIE = 'jiffy_oauth'
/** A sign-in that waits for its code. Sent only to the sign-in routes, and never part of an address. */
const CHALLENGE_COOKIE = 'jiffy_2fa'

export function bindOAuthState(c: Context<Env>, authorizeUrl: string, secure: boolean) {
  setCookie(c, STATE_COOKIE, new URL(authorizeUrl).searchParams.get('state') ?? '', { httpOnly: true, sameSite: 'Lax', secure, path: '/v1', maxAge: 10 * 60 })
}

export function requireSameBrowser(c: Context<Env>) {
  const state = c.req.query('state')
  const kept = getCookie(c, STATE_COOKIE)
  if (state && (!kept || !safeEqual(kept, state))) throw new AuthError(400, 'this was not started in this browser, or too long ago; start again', 'bad_state')
}

export function registerAccountRoutes(app: Hono<Env>, o: AccountRouteOptions) {
  const a = o.accounts
  const ctxOf = (c: Context<Env>) => ({ ip: clientAddress(c), userAgent: c.req.header('user-agent') })
  const body = async <T>(c: Context<Env>, schema: z.ZodType<T>): Promise<T> => schema.parse(await c.req.json().catch(() => ({})))
  const secure = o.cookieSecure ?? o.consoleUrl.startsWith('https:')

  const startSession = (c: Context<Env>, s: SessionStart) => {
    setCookie(c, SESSION_COOKIE, s.token, { httpOnly: true, sameSite: 'Lax', secure, path: '/', expires: new Date(s.expiresAt), maxAge: 30 * 24 * 3600 })
    return { token: s.token, expiresAt: s.expiresAt, ...who(s.principal) }
  }
  const who = (p: SessionStart['principal']) => ({ user: { id: p.userId, email: p.email, name: p.name }, memberships: p.memberships, ...(p.guest ? { guest: true } : {}) })

  const holdChallenge = (c: Context<Env>, e: SecondStepNeeded) => setCookie(c, CHALLENGE_COOKIE, e.challenge, { httpOnly: true, sameSite: 'Lax', secure, path: '/v1/auth', maxAge: 10 * 60 })
  /** A session, or the news that a second step is due: then no session cookie is set. */
  const signIn = async (c: Context<Env>, make: () => Promise<SessionStart>, status: 200 | 201 = 200) => {
    try {
      return c.json(startSession(c, await make()), status)
    } catch (e) {
      if (!(e instanceof SecondStepNeeded)) throw e
      holdChallenge(c, e)
      return c.json({ twoFactor: { challenge: e.challenge, mode: e.mode, expiresAt: e.expiresAt } }, status)
    }
  }

  // ---- sign in ----
  // `signedIn` lets the console ask who is signed in only when someone is, so the sign-in page does not provoke a 401 in the browser console
  app.get('/v1/auth/status', async (c) => {
    const cookie = getCookie(c, SESSION_COOKIE)
    const signedIn = !!cookie && !!(await a.authenticate(cookie).catch(() => undefined))
    return c.json({ needsSetup: !(await a.hasUsers()), setupTokenRequired: !!o.setupToken, oauth: o.oauth?.enabled() ?? [], mailConfigured: a.mailConfigured, signedIn, guest: await a.guestAvailable() })
  })

  app.post('/v1/auth/setup', async (c) => {
    const b = await body(c, z.object({ email: Email, name: z.string().max(100).default(''), password: z.string(), setupToken: z.string().optional() }))
    if (o.setupToken && b.setupToken !== o.setupToken) throw new HttpError(403, 'the setup token is missing or wrong')
    await a.createUser({ email: b.email, name: b.name, password: b.password, role: 'agency-owner' }, { onlyIfEmpty: true, actor: 'setup' })
    return signIn(c, () => a.login(b.email, b.password, ctxOf(c)), 201)
  })

  app.post('/v1/auth/login', async (c) => {
    const b = await body(c, z.object({ email: Email, password: z.string().max(500) }))
    return signIn(c, () => a.login(b.email, b.password, ctxOf(c)))
  })

  app.post('/v1/auth/guest', async (c) => {
    // this call needs no password, so another site could use it to put a guest session in the place of somebody's own
    const origin = c.req.header('origin')
    if (origin && ![new URL(c.req.url).origin, new URL(o.consoleUrl).origin, ...(o.trustedOrigins ?? [])].includes(origin)) throw new HttpError(403, 'start a guest visit from the sign-in page')
    const s = await a.startGuestSession(ctxOf(c))
    void o.onGuest?.()
    return c.json(startSession(c, s))
  })

  app.post('/v1/auth/logout', async (c) => {
    const t = c.get('caller').token
    if (t) await a.logout(t, ctxOf(c))
    deleteCookie(c, SESSION_COOKIE, { path: '/' })
    return c.json({ ok: true })
  })

  app.get('/v1/auth/me', (c) => {
    const k = c.get('caller')
    if (k.kind === 'service') return c.json({ service: true, role: k.role, version: APP_VERSION })
    return c.json({ ...who(k.user!), version: APP_VERSION })
  })

  app.post('/v1/auth/password', async (c) => {
    const k = c.get('caller')
    if (!k.user) throw new HttpError(400, 'the API key has no password')
    const b = await body(c, z.object({ current: z.string(), next: z.string() }))
    await a.changePassword(k.user.userId, b.current, b.next, k.user.sessionId, ctxOf(c))
    return c.json({ ok: true })
  })

  app.get('/v1/auth/sessions', async (c) => {
    const k = c.get('caller')
    if (!k.user) return c.json([])
    return c.json((await a.sessions(k.user.userId)).map((s) => ({ ...s, current: s.id === k.user!.sessionId })))
  })
  app.delete('/v1/auth/sessions/:id', async (c) => {
    const k = c.get('caller')
    if (!k.user) throw new HttpError(400, 'the API key has no sessions')
    await a.revokeSession(k.user.userId, c.req.param('id'), ctxOf(c))
    return c.json({ ok: true })
  })
  app.post('/v1/auth/sessions/end-others', async (c) => {
    const k = c.get('caller')
    if (!k.user) throw new HttpError(400, 'the API key has no sessions')
    return c.json({ ok: true, ended: await a.endOtherSessions(k.user.userId, k.user.sessionId, ctxOf(c)) })
  })

  // ---- reset ----
  app.post('/v1/auth/password-reset/request', async (c) => {
    const b = await body(c, z.object({ email: Email }))
    await a.requestReset(b.email, ctxOf(c))
    return c.json({ ok: true, message: 'If this email has an account, a reset link was sent. Without a mail server nothing is emailed: ask the agency owner for the link. If you are the owner, run `pnpm ops reset-link --email you@example.com` on the server. A password nobody has changed since the first start from source is in first-login.txt in the data folder.' }, 202)
  })
  app.post('/v1/auth/password-reset/confirm', async (c) => {
    const b = await body(c, z.object({ token: z.string(), password: z.string() }))
    await a.confirmReset(b.token, b.password, ctxOf(c))
    return c.json({ ok: true })
  })

  // ---- invitations (the person who was invited) ----
  app.get('/v1/auth/invitations/:token', async (c) => c.json(await a.invitationInfo(c.req.param('token'))))
  app.post('/v1/auth/invitations/:token/accept', async (c) => {
    const b = await body(c, z.object({ name: z.string().max(100).optional(), password: z.string() }))
    return signIn(c, () => a.acceptInvitation(c.req.param('token'), b, ctxOf(c)), 201)
  })

  // ---- OAuth: the browser is redirected, so failures go back to the console as a message ----
  app.get('/v1/auth/oauth/:provider/start', async (c) => {
    if (!o.oauth) throw new HttpError(404, 'sign-in with GitHub or Google is not set up')
    try {
      const { url } = await o.oauth.start(c.req.param('provider'), { redirect: c.req.query('redirect'), invitation: c.req.query('invitation') })
      bindOAuthState(c, url, secure)
      return c.redirect(url, 302)
    } catch (e) {
      if (e instanceof AuthError) return c.redirect(`${o.consoleUrl}/login?oauth_error=${encodeURIComponent(e.message)}`, 302)
      throw e
    }
  })
  app.get('/v1/auth/oauth/:provider/callback', async (c) => {
    if (!o.oauth) throw new HttpError(404, 'sign-in with GitHub or Google is not set up')
    try {
      requireSameBrowser(c)
      const s = await o.oauth.callback(c.req.param('provider'), { code: c.req.query('code'), state: c.req.query('state'), error: c.req.query('error') }, ctxOf(c))
      startSession(c, s)
      return c.redirect(`${o.consoleUrl}${s.redirect}`, 302)
    } catch (e) {
      if (e instanceof SecondStepNeeded) {
        holdChallenge(c, e)
        return c.redirect(`${o.consoleUrl}/#/two-step`, 302)
      }
      if (e instanceof AuthError) return c.redirect(`${o.consoleUrl}/login?oauth_error=${encodeURIComponent(e.message)}`, 302)
      throw e
    }
  })

  // ---- two-step sign-in: the step itself (no session yet) ----
  const Step = z.object({ challenge: z.string().max(200).optional(), code: z.string().max(100) })
  const challengeOf = (c: Context<Env>, sent?: string) => sent ?? getCookie(c, CHALLENGE_COOKIE) ?? ''
  const stepDone = (c: Context<Env>, s: SessionStart) => {
    deleteCookie(c, CHALLENGE_COOKIE, { path: '/v1/auth' })
    return startSession(c, s)
  }
  app.get('/v1/auth/two-factor/challenge', async (c) => c.json({ mode: (await a.twoFactor.peek(challengeOf(c))).mode }))
  app.post('/v1/auth/two-factor/verify', async (c) => {
    const b = await body(c, Step)
    const s = await a.verifySecondStep(challengeOf(c, b.challenge), b.code, ctxOf(c))
    return c.json({ ...stepDone(c, s), redirect: s.redirect })
  })
  app.post('/v1/auth/two-factor/enroll/start', async (c) => {
    const b = await body(c, z.object({ challenge: z.string().max(200).optional() }))
    return c.json(await a.enrolDuringSignIn(challengeOf(c, b.challenge)))
  })
  app.post('/v1/auth/two-factor/enroll/confirm', async (c) => {
    const b = await body(c, Step)
    const s = await a.confirmDuringSignIn(challengeOf(c, b.challenge), b.code, ctxOf(c))
    return c.json({ ...stepDone(c, s), redirect: s.redirect, recoveryCodes: s.recoveryCodes })
  })

  // ---- two-step sign-in: the signed-in person's own settings ----
  const me = (c: Context<Env>) => {
    const k = c.get('caller')
    if (!k.user) throw new HttpError(400, 'the API key has no two-step sign-in')
    return k.user
  }
  const Code = z.object({ code: z.string().max(100) })
  app.get('/v1/auth/two-factor', async (c) => c.json(await a.twoFactor.status(me(c).userId)))
  app.post('/v1/auth/two-factor/start', async (c) => {
    const u = me(c)
    const b = await body(c, z.object({ password: z.string().max(500).optional() }))
    return c.json(await a.twoFactor.start(u.userId, b.password, ctxOf(c)))
  })
  app.post('/v1/auth/two-factor/confirm', async (c) => {
    const u = me(c)
    const b = await body(c, Code)
    return c.json(await a.twoFactor.confirm(u.userId, b.code, u.sessionId, ctxOf(c)))
  })
  app.post('/v1/auth/two-factor/disable', async (c) => {
    const u = me(c)
    const b = await body(c, Code)
    await a.twoFactor.disable(u.userId, b.code, ctxOf(c))
    return c.json({ ok: true })
  })
  app.post('/v1/auth/two-factor/recovery-codes', async (c) => {
    const u = me(c)
    const b = await body(c, Code)
    return c.json(await a.twoFactor.regenerate(u.userId, b.code, ctxOf(c)))
  })

  // ---- workspaces ----
  app.get('/v1/workspaces', async (c) => {
    const k = c.get('caller')
    const all = k.kind === 'service' || k.memberships.some((m) => isAgencyRole(m.role))
    const list = await a.workspaces(all ? undefined : k.memberships.map((m) => m.tenantId!).filter(Boolean))
    return c.json(k.user?.guest ? list.map((w) => ({ ...w, contactEmail: null })) : list)
  })
  app.post('/v1/workspaces', async (c) => {
    const b = await body(c, z.object({ id: z.string(), name: z.string(), contactEmail: z.string().optional() }))
    return c.json(await a.createWorkspace(b, c.get('actor')), 201)
  })
  app.patch('/v1/workspaces/:id', async (c) => {
    const b = await body(c, z.object({ name: z.string().optional(), status: z.enum(['active', 'suspended']).optional(), contactEmail: z.string().nullable().optional(), allowPrompts: z.boolean().optional() }))
    return c.json(await a.updateWorkspace(c.req.param('id'), b, c.get('actor')))
  })

  // ---- members and invitations (the people who run a workspace) ----
  app.get('/v1/members', async (c) => {
    const scope = scopeOf(c)
    const rows = await a.members(scope === 'all' ? undefined : scope)
    const ws = c.req.query('workspace')
    return c.json(ws ? rows.filter((r) => r.tenantId === ws) : rows)
  })
  app.put('/v1/members/:id', async (c) => {
    const b = await body(c, z.object({ role: RoleName }))
    const m = await a.member(c.req.param('id'))
    const k = c.get('caller')
    if (!m || !inScope(scopeOf(c), m.tenantId)) throw new HttpError(404, 'member not found')
    if (k.user && m.userId === k.user.userId) throw new HttpError(409, 'you cannot change your own seat')
    const by = grantor(c, m.tenantId)
    if (!by || !canGrant(by, b.role, m.tenantId) || !canGrant(by, m.role, m.tenantId)) throw new HttpError(403, 'you may not give or change that role')
    await a.setMemberRole(m.membershipId, b.role, c.get('actor'))
    return c.json({ ok: true })
  })
  app.delete('/v1/members/:id', async (c) => {
    const m = await a.member(c.req.param('id'))
    const k = c.get('caller')
    if (!m || !inScope(scopeOf(c), m.tenantId)) throw new HttpError(404, 'member not found')
    if (k.user && m.userId === k.user.userId) throw new HttpError(409, 'you cannot remove your own seat')
    const by = grantor(c, m.tenantId)
    if (!by || !canGrant(by, m.role, m.tenantId)) throw new HttpError(403, 'you may not remove that seat')
    await a.removeMember(m.membershipId, c.get('actor'))
    return c.json({ ok: true })
  })

  /** The seat the caller grants from, for a target workspace, or null. */
  function grantor(c: Context<Env>, tenantId: string | null): { role: Role; tenantId: string | null } | null {
    const k = c.get('caller')
    if (k.kind === 'service' || k.memberships.some((m) => m.role === 'agency-owner')) return { role: 'agency-owner', tenantId: null }
    const seat = k.memberships.find((m) => m.role === 'client-admin' && m.tenantId === tenantId)
    return seat ? { role: 'client-admin', tenantId } : null
  }

  app.get('/v1/invitations', async (c) => {
    const scope = scopeOf(c)
    return c.json(await a.invitations(scope === 'all' ? undefined : scope))
  })
  app.post('/v1/invitations', async (c) => {
    const b = await body(c, z.object({ email: Email, role: RoleName, workspace: z.string().optional() }))
    const tenantId = isAgencyRole(b.role) ? null : (b.workspace ?? (scopeOf(c) !== 'all' && (scopeOf(c) as string[]).length === 1 ? (scopeOf(c) as string[])[0] : c.req.header('x-tenant-id') ?? null))
    const by = grantor(c, tenantId)
    if (!by || !canGrant(by, b.role, tenantId)) throw new HttpError(403, 'you may not invite that role to that workspace')
    return c.json(await a.invite({ email: b.email, role: b.role, tenantId, by: c.get('actor') }), 201)
  })
  app.delete('/v1/invitations/:id', async (c) => {
    const scope = scopeOf(c)
    const inv = (await a.invitations(scope === 'all' ? undefined : scope)).find((i) => i.id === c.req.param('id'))
    if (!inv) throw new HttpError(404, 'invitation not found')
    await a.revokeInvitation(inv.id, c.get('actor'))
    return c.json({ ok: true })
  })

  // ---- the agency owner ----
  app.get('/v1/users', async (c) => c.json(await a.users()))
  app.post('/v1/users/:id/disable', async (c) => {
    const k = c.get('caller')
    if (k.user && k.user.userId === c.req.param('id')) throw new HttpError(409, 'you cannot disable yourself')
    await a.setUserStatus(c.req.param('id'), 'disabled', c.get('actor'))
    return c.json({ ok: true })
  })
  app.post('/v1/users/:id/enable', async (c) => {
    await a.setUserStatus(c.req.param('id'), 'active', c.get('actor'))
    return c.json({ ok: true })
  })
  app.get('/v1/security/two-factor', async (c) => c.json(await a.twoFactorRule()))
  app.put('/v1/security/two-factor', async (c) => {
    const k = c.get('caller')
    if (!k.user) throw new HttpError(400, 'a signed-in owner changes this; on the server `pnpm ops two-factor-off` turns it off')
    const b = await body(c, z.object({ required: z.enum(['off', 'agency', 'everyone']) }))
    return c.json(await a.setTwoFactorRule(b.required, c.get('actor'), k.user.userId, ctxOf(c)))
  })
  /** For a signed-in owner only: with the machine key, which makes reset links too, anybody's account could be taken over. */
  app.post('/v1/users/:id/two-factor/reset', async (c) => {
    const k = c.get('caller')
    if (!k.user) throw new HttpError(400, 'a signed-in owner resets two-step sign-in; on the server use: pnpm ops two-factor-reset')
    if (k.user.userId === c.req.param('id')) throw new HttpError(409, 'turn your own two-step sign-in off with a code instead')
    await a.resetTwoFactor(c.req.param('id'), c.get('actor'), ctxOf(c))
    return c.json({ ok: true })
  })
  /** Makes a reset link by hand and shows it. The way out when no mail server exists. */
  app.post('/v1/users/:id/reset-link', async (c) => c.json(await a.resetLinkFor(c.req.param('id'), c.get('actor'))))
  /** Invitation and reset links that were not emailed (no SMTP, or it failed). */
  app.get('/v1/outbox', async (c) => c.json(await a.outbox()))
  app.get('/v1/account-events', async (c) => {
    const n = Math.trunc(Number(c.req.query('limit') || 100))
    return c.json(await a.audit(Number.isNaN(n) ? 100 : Math.min(500, Math.max(1, n))))
  })
}
