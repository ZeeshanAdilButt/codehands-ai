import { guardedFetch, untilAborted } from '@ap/core'
import type { Http, HttpRequest, HttpResponse } from '@ap/ports'
import { createAuthenticator, authFromConnection, type AuthConfig, type Authenticator } from './auth.ts'
import { parseSecret, realFetch, realSleep, type Deps, type DriverContext } from './fetch.ts'

export interface RestOptions extends Deps {
  baseUrl?: string
  auth?: AuthConfig | Authenticator
  headers?: Record<string, string>
  timeoutMs?: number
  /** Retries for 429 (any method) and for 502/503/504 (only GET, HEAD, PUT, DELETE, or a POST with an idempotency key). */
  maxRetries?: number
  /** Longest wait the connector accepts from Retry-After. Longer means fail now and let the run retry. */
  maxWaitMs?: number
  userAgent?: string
  /** Hosts the connection may call. A full URL to any other host is refused (no SSRF through an absolute url). */
  allowHosts?: string[]
}

export class RestError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
  }
}

function retryAfterMs(h: Headers, now: number): number | undefined {
  const v = h.get('retry-after')
  if (!v) return undefined
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000)
  const t = Date.parse(v)
  return Number.isNaN(t) ? undefined : Math.max(0, t - now)
}

function encodeBody(body: unknown, headers: Record<string, string>): string | Uint8Array | undefined {
  if (body === undefined || body === null) return undefined
  const has = (k: string) => Object.keys(headers).some((x) => x.toLowerCase() === k)
  if (body instanceof URLSearchParams) {
    if (!has('content-type')) headers['content-type'] = 'application/x-www-form-urlencoded'
    return body.toString()
  }
  if (body instanceof Uint8Array || typeof body === 'string') {
    if (!has('content-type')) headers['content-type'] = typeof body === 'string' ? 'text/plain' : 'application/octet-stream'
    return body
  }
  if (!has('content-type')) headers['content-type'] = 'application/json'
  return JSON.stringify(body)
}

/**
 * A generic REST client behind the `Http` port. It adds auth, a timeout, retries with Retry-After,
 * and one token refresh on 401. It is the base for every named connector (HubSpot, Odoo, Business Central, Gmail).
 */
export function createRestHttp(o: RestOptions): Http {
  // a stand-in never leaves the process, so its host names are not looked up
  const fetchFn = o.fetch ? guardedFetch(o.fetch, { resolve: false }) : realFetch
  const sleep = o.sleep ?? realSleep
  const now = o.now ?? Date.now
  const auth: Authenticator = o.auth && 'apply' in o.auth ? o.auth : createAuthenticator(o.auth ?? { type: 'none' }, o)
  const maxRetries = o.maxRetries ?? 3
  const maxWait = o.maxWaitMs ?? 30_000
  const base = o.baseUrl?.replace(/\/+$/, '')
  const allow = new Set((o.allowHosts ?? (base ? [new URL(base).host] : [])).map((h) => h.toLowerCase()))

  return {
    async request(req: HttpRequest): Promise<HttpResponse> {
      const full = /^https?:\/\//i.test(req.url) ? req.url : `${base ?? ''}${req.url.startsWith('/') ? '' : '/'}${req.url}`
      if (!/^https?:\/\//i.test(full)) throw new RestError(`no base url for ${req.url}`)
      if (allow.size && !allow.has(new URL(full).host.toLowerCase())) throw new RestError(`host ${new URL(full).host} is not allowed for this connection`)
      // a connection set up with https never sends its secret in clear text
      if (/^https:/i.test(base ?? '') && /^http:/i.test(full)) throw new RestError(`this connection uses https, so nothing is sent to the http address of ${new URL(full).host}`)
      let refreshed = false
      for (let attempt = 0; ; attempt++) {
        req.signal?.throwIfAborted()
        const headers: Record<string, string> = { accept: 'application/json', ...(o.userAgent ? { 'user-agent': o.userAgent } : {}), ...(o.headers ?? {}), ...(req.headers ?? {}) }
        if (req.idempotencyKey) headers['idempotency-key'] = req.idempotencyKey
        const body = encodeBody(req.body, headers)
        const a = await auth.apply({ url: full, headers })
        const ctl = new AbortController()
        const timer = setTimeout(() => ctl.abort(), o.timeoutMs ?? 30_000)
        let res: Response
        let text: string
        try {
          res = await fetchFn(a.url, { method: req.method, headers: a.headers, body: body as any, signal: req.signal ? AbortSignal.any([ctl.signal, req.signal]) : ctl.signal })
          // the time limit covers the body too: a system may send its headers and then stop
          text = await res.text()
        } catch (e: any) {
          req.signal?.throwIfAborted()
          throw new RestError(e?.name === 'AbortError' ? `request timed out: ${req.method} ${new URL(full).pathname} (the system did not answer within ${(o.timeoutMs ?? 30_000) / 1000} s)` : `network error: ${e?.message ?? e}`)
        } finally {
          clearTimeout(timer)
        }
        if (res.status === 401 && !refreshed) {
          refreshed = true
          auth.invalidate()
          continue
        }
        const idempotent = ['GET', 'HEAD', 'PUT', 'DELETE'].includes(req.method) || !!req.idempotencyKey
        const retryable = res.status === 429 || (idempotent && [502, 503, 504].includes(res.status))
        if (retryable && attempt < maxRetries) {
          const wait = retryAfterMs(res.headers, now()) ?? Math.min(maxWait, 500 * 2 ** attempt)
          if (wait > maxWait) throw new RestError(`rate limited; the system asks to wait ${Math.round(wait / 1000)} s (limit ${Math.round(maxWait / 1000)} s)`, res.status)
          await untilAborted(sleep(wait), req.signal)
          continue
        }
        const outHeaders: Record<string, string> = {}
        res.headers.forEach((v, k) => (outHeaders[k] = v))
        let parsed: unknown = text
        if (!text) parsed = null
        else {
          try {
            parsed = JSON.parse(text)
          } catch {
            parsed = text
          }
        }
        return { status: res.status, headers: outHeaders, body: parsed }
      }
    },
  }
}

/** Throws a clear error for a non 2xx answer. Connectors use it so a failed outside call fails the box. */
export function ok(res: HttpResponse, what: string): any {
  if (res.status >= 200 && res.status < 300) return res.body
  const detail = typeof res.body === 'string' ? res.body : JSON.stringify(res.body)
  throw new RestError(`${what} failed with ${res.status}: ${detail.slice(0, 300)}`, res.status)
}

/** Connection driver for kind `rest`. settings: { baseUrl, auth: {type,...}, headers?, timeoutMs?, maxRetries?, allowHosts? }. */
export function restDriver(deps: Deps = {}) {
  return async ({ settings, secret }: DriverContext): Promise<Http> => {
    if (!settings.baseUrl) throw new Error('rest connection needs settings.baseUrl')
    return createRestHttp({ ...deps, baseUrl: settings.baseUrl, headers: settings.headers, timeoutMs: settings.timeoutMs, maxRetries: settings.maxRetries, allowHosts: settings.allowHosts, userAgent: 'CodeHandsAI/0.1', auth: authFromConnection(settings, parseSecret(secret)) })
  }
}
