import type { Hono } from 'hono'
import type { DatabaseRoot, Http } from '@ap/ports'
import { handleSlackInteraction, handleWhatsAppWebhook, verifyWhatsAppChallenge, type Decision, type ReviewDispatcher, type SlackChannel } from '@ap/connectors'

/**
 * Public endpoints for people answering outside the console. None of them uses the console's API key: each one
 * proves itself in its own way (a signed link, Slack's signing secret, Meta's app secret), and an answer is only
 * ever the same `answerReview` call the console makes.
 */
export interface HumanRoutes {
  dispatcher: ReviewDispatcher
  slack?: { channel: SlackChannel; signingSecret: string }
  whatsapp?: { http: Http; appSecret: string; verifyToken: string }
}

const ACTIONS: Decision[] = ['approve', 'change', 'reject']

export function mountHumanRoutes(app: Hono<any>, root: DatabaseRoot, h: HumanRoutes) {
  const html = (c: any, r: { status: number; html: string }) => c.html(r.html, r.status, { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })

  app.get('/hr/:token', async (c) => html(c, await h.dispatcher.linkPage(c.req.param('token'))))
  app.get('/hr/:token/:action', async (c) => {
    const a = c.req.param('action') as Decision
    if (!ACTIONS.includes(a)) return c.text('not found', 404)
    return html(c, await h.dispatcher.linkPage(c.req.param('token'), a))
  })
  app.post('/hr/:token/:action', async (c) => {
    const a = c.req.param('action') as Decision
    if (!ACTIONS.includes(a)) return c.text('not found', 404)
    const form = Object.fromEntries(new URLSearchParams(await c.req.text())) as Record<string, string>
    return html(c, await h.dispatcher.linkSubmit(c.req.param('token'), a, form))
  })

  if (h.slack) {
    const s = h.slack
    app.post('/hooks/slack', async (c) => {
      const rawBody = await c.req.text()
      const headers: Record<string, string> = {}
      c.req.raw.headers.forEach((v, k) => (headers[k] = v))
      const r = await handleSlackInteraction({ dispatcher: h.dispatcher, slack: s.channel, signingSecret: s.signingSecret, rawBody, headers })
      return r.body === undefined ? c.body(null, r.status as any) : c.json(r.body as any, r.status as any)
    })
  }

  if (h.whatsapp) {
    const w = h.whatsapp
    app.get('/hooks/whatsapp', (c) => {
      const ch = verifyWhatsAppChallenge(c.req.query(), w.verifyToken)
      return ch === undefined ? c.text('forbidden', 403) : c.text(ch)
    })
    app.post('/hooks/whatsapp', async (c) => {
      const rawBody = await c.req.text()
      const r = await handleWhatsAppWebhook({ dispatcher: h.dispatcher, root, http: w.http, appSecret: w.appSecret, rawBody, signature: c.req.header('x-hub-signature-256') })
      return c.json({ ok: r.status === 200 }, r.status as any)
    })
  }
}

/**
 * Runs the dispatcher on a timer for the given tenants: first messages, reminders and escalations. Returns a stop
 * function. A failed pass is logged and tried again on the next tick; sent steps are never sent twice.
 */
export function startReviewDispatch(d: ReviewDispatcher, tenants: () => Promise<string[]>, o: { everyMs?: number; onError?: (e: unknown) => void } = {}): () => void {
  let busy = false
  const t = setInterval(async () => {
    if (busy) return
    busy = true
    try {
      for (const tenant of await tenants()) await d.tick(tenant).catch((e) => o.onError?.(e))
    } catch (e) {
      o.onError?.(e)
    } finally {
      busy = false
    }
  }, o.everyMs ?? 30_000)
  t.unref?.()
  return () => clearInterval(t)
}
