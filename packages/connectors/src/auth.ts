import { realFetch, type Deps } from './fetch.ts'

export type AuthConfig =
  | { type: 'none' }
  | { type: 'api_key'; in: 'header' | 'query'; name: string; value: string }
  | { type: 'bearer'; token: string }
  | { type: 'basic'; username: string; password: string }
  | {
      type: 'oauth2_client_credentials'
      tokenUrl: string
      clientId: string
      clientSecret: string
      scope?: string
      audience?: string
      /** `body` sends the client id and secret as form fields, `basic` in the Authorization header. */
      clientAuth?: 'body' | 'basic'
      extra?: Record<string, string>
    }
  | {
      /** A long-lived refresh token swapped for short access tokens (Gmail, HubSpot OAuth apps). */
      type: 'oauth2_refresh'
      tokenUrl: string
      clientId: string
      clientSecret: string
      refreshToken: string
      scope?: string
    }

export interface Authenticator {
  /** Returns the url and headers with credentials added. Never mutates the input. */
  apply(req: { url: string; headers: Record<string, string> }): Promise<{ url: string; headers: Record<string, string> }>
  /** Called after a 401: drop any cached token so the next apply fetches a new one. */
  invalidate(): void
}

class TokenCache {
  private token?: { value: string; expiresAt: number }
  private inflight?: Promise<string>
  constructor(private fetchToken: () => Promise<{ access_token: string; expires_in?: number }>, private now: () => number) {}
  async get(): Promise<string> {
    if (this.token && this.token.expiresAt - 60_000 > this.now()) return this.token.value
    if (!this.inflight) {
      this.inflight = this.fetchToken()
        .then((r) => {
          this.token = { value: r.access_token, expiresAt: this.now() + (r.expires_in ?? 300) * 1000 }
          return r.access_token
        })
        .finally(() => (this.inflight = undefined))
    }
    return this.inflight
  }
  clear() {
    this.token = undefined
  }
}

async function postForm(fetchFn: typeof realFetch, url: string, form: Record<string, string>, headers: Record<string, string> = {}, timeoutMs = 30_000) {
  let res: Response
  let text: string
  try {
    res = await fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', ...headers }, body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(timeoutMs) })
    text = await res.text()
  } catch (e: any) {
    if (e?.name !== 'TimeoutError' && e?.name !== 'AbortError') throw e
    throw new Error(`token request timed out (the sign-in server did not answer within ${timeoutMs / 1000} s)`)
  }
  let body: any
  try {
    body = JSON.parse(text)
  } catch {
    body = { raw: text }
  }
  if (res.status >= 400 || !body.access_token) {
    // never echo the whole body: it may carry hints about the secret
    throw new Error(`token request to ${new URL(url).host} failed (${res.status}): ${body.error ?? 'no access_token'}${body.error_description ? ` - ${String(body.error_description).slice(0, 200)}` : ''}`)
  }
  return body as { access_token: string; expires_in?: number }
}

export function createAuthenticator(cfg: AuthConfig, deps: Deps = {}): Authenticator {
  const fetchFn = deps.fetch ?? realFetch
  const now = deps.now ?? Date.now
  // the connection's own time limit, when it has one, is the token request's too
  const timeoutMs = (deps as { timeoutMs?: number }).timeoutMs
  switch (cfg.type) {
    case 'none':
      return { apply: async (r) => r, invalidate() {} }
    case 'api_key':
      return {
        async apply(r) {
          if (cfg.in === 'header') return { url: r.url, headers: { ...r.headers, [cfg.name]: cfg.value } }
          const u = new URL(r.url)
          u.searchParams.set(cfg.name, cfg.value)
          return { url: u.toString(), headers: r.headers }
        },
        invalidate() {},
      }
    case 'bearer':
      return { apply: async (r) => ({ url: r.url, headers: { ...r.headers, authorization: `Bearer ${cfg.token}` } }), invalidate() {} }
    case 'basic': {
      const v = Buffer.from(`${cfg.username}:${cfg.password}`).toString('base64')
      return { apply: async (r) => ({ url: r.url, headers: { ...r.headers, authorization: `Basic ${v}` } }), invalidate() {} }
    }
    case 'oauth2_client_credentials': {
      const cache = new TokenCache(() => {
        const form: Record<string, string> = { grant_type: 'client_credentials', ...(cfg.scope ? { scope: cfg.scope } : {}), ...(cfg.audience ? { audience: cfg.audience } : {}), ...(cfg.extra ?? {}) }
        const headers: Record<string, string> = {}
        if (cfg.clientAuth === 'basic') headers.authorization = `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64')}`
        else {
          form.client_id = cfg.clientId
          form.client_secret = cfg.clientSecret
        }
        return postForm(fetchFn, cfg.tokenUrl, form, headers, timeoutMs)
      }, now)
      return { async apply(r) { return { url: r.url, headers: { ...r.headers, authorization: `Bearer ${await cache.get()}` } } }, invalidate: () => cache.clear() }
    }
    case 'oauth2_refresh': {
      const cache = new TokenCache(
        () => postForm(fetchFn, cfg.tokenUrl, { grant_type: 'refresh_token', refresh_token: cfg.refreshToken, client_id: cfg.clientId, client_secret: cfg.clientSecret, ...(cfg.scope ? { scope: cfg.scope } : {}) }, {}, timeoutMs),
        now,
      )
      return { async apply(r) { return { url: r.url, headers: { ...r.headers, authorization: `Bearer ${await cache.get()}` } } }, invalidate: () => cache.clear() }
    }
  }
}

/**
 * Builds an AuthConfig from a connection row: non-secret settings plus the secret string.
 * settings.auth = { type, ...non secret fields }. The secret is a plain string (token, api key, client secret,
 * "user:password") or a JSON object with named parts (clientSecret, refreshToken, ...).
 */
export function authFromConnection(settings: Record<string, any>, secret: Record<string, string> | string | undefined): AuthConfig {
  const a = settings.auth ?? { type: 'none' }
  const part = (name: string) => (typeof secret === 'object' ? secret?.[name] : undefined)
  const plain = typeof secret === 'string' ? secret : undefined
  const must = (v: string | undefined, what: string) => {
    if (!v) throw new Error(`auth "${a.type}" needs ${what} in the vault secret`)
    return v
  }
  switch (a.type) {
    case 'none':
      return { type: 'none' }
    case 'api_key':
      return { type: 'api_key', in: a.in ?? 'header', name: a.name ?? 'x-api-key', value: must(plain ?? part('apiKey'), 'the API key') }
    case 'bearer':
      return { type: 'bearer', token: must(plain ?? part('token'), 'the token') }
    case 'basic': {
      if (typeof secret === 'string' && secret.includes(':') && !a.username) {
        const i = secret.indexOf(':')
        return { type: 'basic', username: secret.slice(0, i), password: secret.slice(i + 1) }
      }
      return { type: 'basic', username: a.username ?? must(part('username'), 'the username'), password: must(plain ?? part('password'), 'the password') }
    }
    case 'oauth2_client_credentials':
      return { type: 'oauth2_client_credentials', tokenUrl: a.tokenUrl, clientId: a.clientId ?? must(part('clientId'), 'the client id'), clientSecret: must(plain ?? part('clientSecret'), 'the client secret'), scope: a.scope, audience: a.audience, clientAuth: a.clientAuth, extra: a.extra }
    case 'oauth2_refresh':
      return { type: 'oauth2_refresh', tokenUrl: a.tokenUrl, clientId: a.clientId ?? must(part('clientId'), 'the client id'), clientSecret: must(part('clientSecret'), 'clientSecret'), refreshToken: must(part('refreshToken'), 'refreshToken'), scope: a.scope }
    default:
      throw new Error(`unknown auth type "${a.type}"`)
  }
}
