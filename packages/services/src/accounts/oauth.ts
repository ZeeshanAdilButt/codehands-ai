import type { Clock, DatabaseRoot } from '@ap/ports'
import { AccountService, normalizeEmail, type SessionStart } from './accounts.ts'
import { AuthError } from './errors.ts'
import { hashToken, newToken, pkcePair } from './tokens.ts'

export type OAuthProviderName = 'github' | 'google'

export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly'
export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send'

export interface OAuthProviderConfig {
  clientId: string
  clientSecret: string
  /** Override only in tests. */
  endpoints?: Partial<{ authorize: string; token: string; user: string; emails: string }>
}

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>

const DEFAULTS = {
  github: {
    authorize: 'https://github.com/login/oauth/authorize',
    token: 'https://github.com/login/oauth/access_token',
    user: 'https://api.github.com/user',
    emails: 'https://api.github.com/user/emails',
    scope: 'read:user user:email',
  },
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    user: 'https://openidconnect.googleapis.com/v1/userinfo',
    emails: '',
    scope: 'openid email profile',
  },
} as const

export interface OAuthOptions {
  /** Public base URL of the API, for the redirect address registered with each provider. */
  publicUrl: string
  providers: Partial<Record<OAuthProviderName, OAuthProviderConfig>>
  fetch?: FetchLike
  clock?: Clock
  stateTtlMs?: number
}

/** Only a path on this site is a safe place to send someone after sign-in. */
export function safeRedirect(r: string | undefined | null): string {
  if (!r || !r.startsWith('/') || r.startsWith('//') || r.includes('\\') || /[\r\n]/.test(r)) return '/'
  return r
}

/**
 * Sign in with GitHub or Google using the authorization code flow with PKCE (S256) and a single-use state.
 *
 * An account is never created by a provider on its own. A person gets in when the provider vouches for an
 * email that already has an account here, or when they carry an invitation sent to that same email.
 * Only an email the provider marks verified counts.
 */
export class OAuthService {
  private f: FetchLike
  private clock: Clock
  private ttl: number
  constructor(private root: DatabaseRoot, private accounts: AccountService, private o: OAuthOptions) {
    this.f = o.fetch ?? ((url, init) => fetch(url, init as RequestInit) as any)
    this.clock = o.clock ?? { now: () => new Date() }
    this.ttl = o.stateTtlMs ?? 10 * 60_000
  }

  enabled(): OAuthProviderName[] {
    return (Object.keys(this.o.providers) as OAuthProviderName[]).filter((k) => this.o.providers[k]?.clientId && this.o.providers[k]?.clientSecret)
  }

  private cfg(p: string) {
    if (p !== 'github' && p !== 'google') throw new AuthError(404, 'unknown sign-in provider')
    const c = this.o.providers[p]
    if (!c?.clientId || !c.clientSecret) throw new AuthError(404, `sign-in with ${p} is not set up`, 'provider_off')
    return { name: p as OAuthProviderName, c, e: { ...DEFAULTS[p], ...(c.endpoints ?? {}) } }
  }

  private redirectUri(p: string) {
    return `${this.o.publicUrl.replace(/\/$/, '')}/v1/auth/oauth/${p}/callback`
  }

  private emailConnectRedirectUri() {
    return `${this.o.publicUrl.replace(/\/$/, '')}/v1/oauth/google/email/callback`
  }

  private at(ms = 0) {
    return new Date(this.clock.now().getTime() + ms).toISOString()
  }

  /** The address to send the browser to. */
  async start(provider: string, o: { redirect?: string; invitation?: string } = {}): Promise<{ url: string }> {
    const { name, c, e } = this.cfg(provider)
    const state = newToken()
    const { verifier, challenge } = pkcePair()
    await this.root.query('delete from oauth_states where expires_at < $1::timestamptz', [this.at()])
    await this.root.query('insert into oauth_states (state_hash, provider, code_verifier, redirect, invitation_hash, expires_at) values ($1,$2,$3,$4,$5,$6::timestamptz)', [
      hashToken(state), name, verifier, safeRedirect(o.redirect), o.invitation ? hashToken(o.invitation) : null, this.at(this.ttl),
    ])
    const q = new URLSearchParams({
      client_id: c.clientId, redirect_uri: this.redirectUri(name), response_type: 'code', scope: e.scope, state,
      code_challenge: challenge, code_challenge_method: 'S256',
    })
    return { url: `${e.authorize}?${q}` }
  }

  private async getJson(url: string, token: string) {
    const r = await this.f(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': 'jiffy-ai' } })
    if (!r.ok) throw new AuthError(400, 'the provider refused to share your profile', 'provider_error')
    return r.json()
  }

  private async profile(name: OAuthProviderName, e: { user: string; emails: string }, token: string) {
    const u = await this.getJson(e.user, token)
    if (name === 'google') return { subject: String(u.sub ?? ''), email: u.email ? normalizeEmail(String(u.email)) : '', verified: u.email_verified === true || u.email_verified === 'true', name: String(u.name ?? '') }
    const emails = (await this.getJson(e.emails, token)) as { email: string; primary: boolean; verified: boolean }[]
    const primary = Array.isArray(emails) ? emails.find((x) => x.primary && x.verified) : undefined
    return { subject: String(u.id ?? ''), email: primary ? normalizeEmail(primary.email) : '', verified: !!primary, name: String(u.name ?? u.login ?? '') }
  }

  /** Finishes the flow. Throws AuthError with a message fit to show. Returns the session and where to go next. */
  async callback(provider: string, q: { code?: string; state?: string; error?: string }, ctx: { ip?: string; userAgent?: string } = {}): Promise<SessionStart & { redirect: string }> {
    const { name, c, e } = this.cfg(provider)
    if (q.error) throw new AuthError(400, 'sign-in was cancelled or refused by the provider', 'provider_error')
    if (!q.code || !q.state) throw new AuthError(400, 'the sign-in response is incomplete', 'bad_state')
    // single use: the row is deleted as it is read
    const st = (await this.root.query('delete from oauth_states where state_hash = $1 and provider = $2 and expires_at > $3::timestamptz returning code_verifier, redirect, invitation_hash', [hashToken(q.state), name, this.at()]))[0]
    if (!st) throw new AuthError(400, 'this sign-in attempt expired or was already used; start again', 'bad_state')

    const tr = await this.f(e.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': 'jiffy-ai' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: q.code, redirect_uri: this.redirectUri(name), client_id: c.clientId, client_secret: c.clientSecret, code_verifier: st.code_verifier }).toString(),
    })
    const tj = await tr.json().catch(() => ({}))
    if (!tr.ok || !tj.access_token) throw new AuthError(400, 'the provider did not accept the sign-in', 'provider_error')

    const p = await this.profile(name, e, tj.access_token)
    if (!p.subject) throw new AuthError(400, 'the provider sent no account id', 'provider_error')

    let userId = await this.accounts.identity(name, p.subject)
    if (!userId) {
      if (!p.email || !p.verified) throw new AuthError(403, `${name} has no verified email for you; verify it there first`, 'unverified_email')
      if (st.invitation_hash) {
        const inv = (await this.root.query('select id from invitations where token_hash = $1', [st.invitation_hash]))[0]
        if (!inv) throw new AuthError(404, 'this invitation is not valid any more', 'bad_token')
        userId = await this.acceptWithHash(st.invitation_hash, p.email, p.name)
      } else {
        const u = await this.accounts.userByEmail(p.email)
        if (!u) throw new AuthError(403, 'there is no account for this email; ask for an invitation', 'no_account')
        userId = u.id
      }
      await this.accounts.linkIdentity(name, p.subject, userId, p.email)
    } else if (st.invitation_hash) {
      // someone who has signed in this way before, now invited to another workspace; a used or withdrawn link only signs them in
      const inv = (await this.root.query('select email from invitations where token_hash = $1 and accepted_at is null and revoked_at is null and expires_at > $2::timestamptz', [st.invitation_hash, this.at()]))[0]
      if (inv) {
        const invited = p.verified ? await this.accounts.userByEmail(p.email) : undefined
        // the seat goes to the person signing in, never to another account that happens to hold the invited email
        if (invited?.id !== userId) throw new AuthError(403, `this invitation is for ${inv.email}, not the account you signed in with`, 'wrong_email')
        if (invited.status === 'active') await this.acceptWithHash(st.invitation_hash, p.email, p.name)
      }
    }
    const s = await this.accounts.startSessionFor(userId, name, { ...ctx, redirect: safeRedirect(st.redirect) })
    return { ...s, redirect: safeRedirect(st.redirect) }
  }

  /** Starts a Google OAuth flow to connect a tenant's Gmail account (offline refresh token + gmail.readonly by default). */
  async startEmailConnect(tenantId: string, o: { redirect?: string; scopes?: string[] } = {}): Promise<{ url: string }> {
    const { c, e } = this.cfg('google')
    const state = newToken()
    const { verifier, challenge } = pkcePair()
    await this.root.query('delete from oauth_states where expires_at < $1::timestamptz', [this.at()])
    await this.root.query(
      'insert into oauth_states (state_hash, provider, code_verifier, redirect, invitation_hash, expires_at) values ($1,$2,$3,$4,$5,$6::timestamptz)',
      [hashToken(state), 'google-email', verifier, JSON.stringify({ tenantId, redirect: safeRedirect(o.redirect) }), null, this.at(this.ttl)],
    )
    const scopes = o.scopes?.length ? o.scopes : ['openid', 'email', GMAIL_READONLY_SCOPE]
    const q = new URLSearchParams({
      client_id: c.clientId,
      redirect_uri: this.emailConnectRedirectUri(),
      response_type: 'code',
      scope: scopes.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    })
    return { url: `${e.authorize}?${q}` }
  }

  /** Finishes the Google email OAuth flow, returning the tenantId and OAuth tokens to store in Vault. */
  async callbackEmailConnect(q: { code?: string; state?: string; error?: string }): Promise<{
    tenantId: string
    redirect: string
    email?: string
    tokens: { accessToken: string; refreshToken?: string; expiresIn?: number; scope?: string }
  }> {
    const { c, e } = this.cfg('google')
    if (q.error) throw new AuthError(400, 'Google email connection was cancelled or refused', 'provider_error')
    if (!q.code || !q.state) throw new AuthError(400, 'the email connection response is incomplete', 'bad_state')
    const st = (
      await this.root.query(
        'delete from oauth_states where state_hash = $1 and provider = $2 and expires_at > $3::timestamptz returning code_verifier, redirect',
        [hashToken(q.state), 'google-email', this.at()],
      )
    )[0]
    if (!st) throw new AuthError(400, 'this email connection attempt expired or was already used; start again', 'bad_state')

    let meta: { tenantId?: string; redirect?: string } = {}
    try {
      meta = JSON.parse(String(st.redirect ?? '{}'))
    } catch {
      meta = {}
    }
    if (!meta.tenantId) throw new AuthError(400, 'the email connection state is missing its workspace', 'bad_state')

    const tr = await this.f(e.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': 'jiffy-ai' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: q.code,
        redirect_uri: this.emailConnectRedirectUri(),
        client_id: c.clientId,
        client_secret: c.clientSecret,
        code_verifier: st.code_verifier,
      }).toString(),
    })
    const tj = await tr.json().catch(() => ({}))
    if (!tr.ok || !tj.access_token) throw new AuthError(400, 'Google did not accept the email connection code', 'provider_error')

    let email: string | undefined
    if (e.user) {
      try {
        const u = await this.getJson(e.user, tj.access_token)
        if (u?.email) email = normalizeEmail(String(u.email))
      } catch {
        // profile lookup is best-effort for display only
      }
    }

    return {
      tenantId: meta.tenantId,
      redirect: safeRedirect(meta.redirect),
      ...(email ? { email } : {}),
      tokens: {
        accessToken: String(tj.access_token),
        ...(tj.refresh_token ? { refreshToken: String(tj.refresh_token) } : {}),
        ...(typeof tj.expires_in === 'number' ? { expiresIn: tj.expires_in } : {}),
        ...(typeof tj.scope === 'string' ? { scope: tj.scope } : {}),
      },
    }
  }

  /** The state keeps only the hash of the invitation token, so the accept step looks the invitation up by hash. */
  private async acceptWithHash(tokenHash: string, email: string, name: string): Promise<string> {
    const row = (await this.root.query(
      `select id, email, role, tenant_id from invitations where token_hash = $1 and accepted_at is null and revoked_at is null and expires_at > $2::timestamptz`,
      [tokenHash, this.at()],
    ))[0]
    if (!row) throw new AuthError(404, 'this invitation is not valid any more', 'bad_token')
    return this.accounts.acceptInvitationRow(row as any, email, name)
  }
}
