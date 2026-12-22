import type { FetchFn } from '@ap/connectors'

export interface Seen {
  method: string
  url: string
  headers: Record<string, string>
  body?: string
}

export type Handler = (req: Seen) => { status?: number; headers?: Record<string, string>; json?: unknown; text?: string } | undefined

/** A stand-in for the network. Records every request. Unmatched requests answer 599 so a test fails loudly. */
export function fakeFetch(handler: Handler): { fetch: FetchFn; seen: Seen[] } {
  const seen: Seen[] = []
  const fetch: FetchFn = async (url, init) => {
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(init?.headers ?? {})) headers[k.toLowerCase()] = String(v)
    const req: Seen = { method: init?.method ?? 'GET', url, headers, body: init?.body === undefined ? undefined : String(init.body) }
    seen.push(req)
    const r = handler(req) ?? { status: 599, text: `no fake answer for ${req.method} ${url}` }
    const body = r.json !== undefined ? JSON.stringify(r.json) : (r.text ?? '')
    return new Response(r.status === 204 ? null : body, { status: r.status ?? 200, headers: { 'content-type': r.json !== undefined ? 'application/json' : 'text/plain', ...(r.headers ?? {}) } })
  }
  return { fetch, seen }
}

export const noSleep = async () => {}
