import { guardedFetch } from '@ap/core'
import type { Http, HttpRequest, HttpResponse } from '@ap/ports'

export type FetchLike = (url: string, init: any) => Promise<{ status: number; headers: { forEach(cb: (v: string, k: string) => void): void }; text(): Promise<string> }>

/** Real HTTP with a timeout. Never used by tests (they use FakeHttp or a stub fetch). */
export class FetchHttp implements Http {
  constructor(private o: { baseUrl?: string; headers?: Record<string, string>; timeoutMs?: number; fetch?: FetchLike } = {}) {}

  async request(req: HttpRequest): Promise<HttpResponse> {
    // a stand-in never leaves the process, so its host names are not looked up
    const f = this.o.fetch ? guardedFetch(this.o.fetch, { resolve: false }) : guardedFetch(globalThis.fetch as any as FetchLike)
    const url = req.url.startsWith('http') ? req.url : (this.o.baseUrl ?? '') + req.url
    // the connection's own headers carry its secret: they go to the origin of its base address (protocol, host and port) and nowhere else
    const own = this.o.headers && this.o.baseUrl && URL.canParse(url) && new URL(url).origin === new URL(this.o.baseUrl).origin ? this.o.headers : {}
    const ctl = new AbortController()
    const t = setTimeout(() => ctl.abort(), this.o.timeoutMs ?? 30000)
    try {
      const res = await f(url, {
        method: req.method,
        headers: { 'content-type': 'application/json', ...own, ...(req.headers ?? {}), ...(req.idempotencyKey ? { 'idempotency-key': req.idempotencyKey } : {}) },
        body: req.body === undefined ? undefined : JSON.stringify(req.body),
        signal: req.signal ? AbortSignal.any([ctl.signal, req.signal]) : ctl.signal,
      })
      const text = await res.text()
      const headers: Record<string, string> = {}
      res.headers.forEach((v, k) => (headers[k] = v))
      let body: unknown = text
      try {
        body = text ? JSON.parse(text) : null
      } catch {
        body = text
      }
      return { status: res.status, headers, body }
    } finally {
      clearTimeout(t)
    }
  }
}

export type FakeRoute = (req: HttpRequest) => HttpResponse | Promise<HttpResponse>

/** A stand-in for an outside system. Keeps every request so tests can count them. */
export class FakeHttp implements Http {
  readonly requests: HttpRequest[] = []
  private routes: { method: string; match: RegExp; handler: FakeRoute }[] = []

  on(method: HttpRequest['method'], pathPattern: string | RegExp, handler: FakeRoute): this {
    const match = typeof pathPattern === 'string' ? new RegExp('^' + pathPattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&') + '$') : pathPattern
    this.routes.push({ method, match, handler })
    return this
  }

  async request(req: HttpRequest): Promise<HttpResponse> {
    this.requests.push(req)
    const path = req.url.replace(/^https?:\/\/[^/]+/, '')
    const r = this.routes.find((x) => x.method === req.method && x.match.test(path))
    if (!r) return { status: 404, headers: {}, body: { error: `no fake route for ${req.method} ${path}` } }
    return r.handler(req)
  }
}
