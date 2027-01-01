import type { FromWorker } from '../worker/messages.ts'
import { successfulPost } from './analytics.ts'

type Answer = Extract<FromWorker, { kind: 'answer' }>
const OURS = /^\/(v1|api|healthz|readyz)(\/|$)/

/**
 * Hands the page's calls to the server in the worker. The screens ask with `fetch`, as they do of a real server, so
 * this is the one place that knows the difference.
 */
export function bridge(worker: Worker): void {
  const real = window.fetch.bind(window)
  const waiting = new Map<number, (a: Answer) => void>()
  let next = 0
  worker.addEventListener('message', ({ data }: MessageEvent<FromWorker>) => {
    if (data.kind !== 'answer') return
    waiting.get(data.id)?.(data)
    waiting.delete(data.id)
  })
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.origin)
    if (url.origin !== location.origin || !OURS.test(url.pathname)) return real(input, init)
    const req = new Request(url, init ?? (input instanceof Request ? input : undefined))
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer()
    const id = ++next
    const a = await new Promise<Answer>((ok) => {
      waiting.set(id, ok)
      worker.postMessage({ id, url: url.href, method: req.method, headers: Object.fromEntries(req.headers), body }, body ? [body] : [])
    })
    if (req.method === 'POST' && a.status >= 200 && a.status < 300) successfulPost(url.pathname)
    return new Response([101, 204, 205, 304].includes(a.status) ? null : a.body, { status: a.status, headers: a.headers })
  }
}
