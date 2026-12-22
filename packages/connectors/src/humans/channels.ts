import { createHmac, timingSafeEqual } from 'node:crypto'
import type { DatabaseRoot, Http } from '@ap/ports'
import { createRestHttp } from '../rest.ts'
import type { Deps } from '../fetch.ts'
import { parseChanges, summarize, type ReviewChannel, type ReviewDispatcher, type ReviewMessage } from './core.ts'

const eqSafe = (a: string, b: string) => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}
const hmacHex = (secret: string, data: string | Buffer) => createHmac('sha256', secret).update(data).digest('hex')

const prefix = (kind: ReviewMessage['step']['kind']) => (kind === 'remind' ? 'Reminder: ' : kind === 'escalate' ? 'Escalated, nobody answered: ' : '')

// =================================================================== Slack
/**
 * Slack (https://docs.slack.dev). Bot token with `chat:write` (and `im:write` for DMs by user id), Interactivity turned
 * on with the request URL pointing at POST /hooks/slack. Messages use Block Kit buttons; Change opens a modal
 * (`views.open`, needs the `trigger_id` from the click). Requests are verified with the signing secret:
 * `v0=` + HMAC-SHA256 of `v0:{timestamp}:{raw body}`, rejected when the timestamp is more than 5 minutes off.
 * chat.postMessage is limited to about one message per second per channel.
 */
export class SlackChannel implements ReviewChannel {
  readonly kind = 'slack'
  constructor(private http: Http) {}

  static http(token: string, deps: Deps = {}): Http {
    return createRestHttp({ ...deps, baseUrl: 'https://slack.com/api', auth: { type: 'bearer', token }, userAgent: 'CodeHandsAI/0.1' })
  }

  async api(method: string, body: unknown): Promise<any> {
    const r = await this.http.request({ method: 'POST', url: `/${method}`, body, headers: { 'content-type': 'application/json; charset=utf-8' } })
    const b: any = r.body
    if (r.status >= 300 || !b?.ok) throw new Error(`slack ${method} failed: ${b?.error ?? r.status}`)
    return b
  }

  async send(m: ReviewMessage) {
    const text = `${prefix(m.step.kind)}${m.review.question}`
    const value = m.review.id
    const blocks = [
      { type: 'section', text: { type: 'mrkdwn', text: `*${prefix(m.step.kind)}${escapeMrkdwn(m.review.question)}*` } },
      { type: 'section', text: { type: 'mrkdwn', text: '```' + summarize(m.review.data, 2500).replace(/```/g, "'''") + '```' } },
      {
        type: 'actions',
        block_id: `review:${m.tenantId}`,
        elements: [
          { type: 'button', style: 'primary', text: { type: 'plain_text', text: 'Approve' }, action_id: 'review_approve', value },
          { type: 'button', text: { type: 'plain_text', text: 'Change' }, action_id: 'review_change', value },
          { type: 'button', style: 'danger', text: { type: 'plain_text', text: 'Reject' }, action_id: 'review_reject', value },
        ],
      },
    ]
    const b = await this.api('chat.postMessage', { channel: m.step.to, text, blocks })
    return { externalId: `${b.channel}:${b.ts}`, state: { channel: b.channel, ts: b.ts } }
  }
}

const escapeMrkdwn = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!)

export function verifySlackSignature(signingSecret: string, headers: Record<string, string | undefined>, rawBody: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const h = (k: string) => headers[k] ?? headers[k.toLowerCase()]
  const ts = h('x-slack-request-timestamp')
  const sig = h('x-slack-signature')
  if (!ts || !sig || Math.abs(nowSec - Number(ts)) > 300) return false
  return eqSafe(`v0=${hmacHex(signingSecret, `v0:${ts}:${rawBody}`)}`, sig)
}

/**
 * Handles a Slack interaction request (the body is `payload=<json>`). Returns the HTTP status and body to send back.
 * Slack wants an answer within 3 seconds, so work stays small: one answer call and one message update.
 */
export async function handleSlackInteraction(o: { dispatcher: ReviewDispatcher; slack: SlackChannel; signingSecret: string; rawBody: string; headers: Record<string, string | undefined>; nowSec?: number }): Promise<{ status: number; body?: unknown }> {
  if (!verifySlackSignature(o.signingSecret, o.headers, o.rawBody, o.nowSec)) return { status: 401, body: { error: 'bad signature' } }
  const payload = JSON.parse(new URLSearchParams(o.rawBody).get('payload') ?? '{}')
  const by = payload.user?.id ?? payload.user?.username ?? 'unknown'

  if (payload.type === 'block_actions') {
    const a = payload.actions?.[0]
    const tenantId = String(a?.block_id ?? '').replace(/^review:/, '')
    const reviewId = a?.value as string
    if (!a || !tenantId || !reviewId) return { status: 200 }
    if (a.action_id === 'review_change') {
      await o.slack.api('views.open', {
        trigger_id: payload.trigger_id,
        view: {
          type: 'modal',
          callback_id: 'review_change',
          private_metadata: JSON.stringify({ t: tenantId, r: reviewId, c: payload.channel?.id ?? payload.container?.channel_id, ts: payload.message?.ts ?? payload.container?.message_ts }),
          title: { type: 'plain_text', text: 'Change and approve' },
          submit: { type: 'plain_text', text: 'Approve with changes' },
          close: { type: 'plain_text', text: 'Cancel' },
          blocks: [
            { type: 'input', block_id: 'changes', label: { type: 'plain_text', text: 'Corrections (field = value lines, or JSON)' }, element: { type: 'plain_text_input', action_id: 'v', multiline: true } },
            { type: 'input', block_id: 'comment', optional: true, label: { type: 'plain_text', text: 'Comment' }, element: { type: 'plain_text_input', action_id: 'v' } },
          ],
        },
      })
      return { status: 200 }
    }
    const decision = a.action_id === 'review_approve' ? 'approve' : a.action_id === 'review_reject' ? 'reject' : undefined
    if (!decision) return { status: 200 }
    const r = await o.dispatcher.respond({ tenantId, reviewId, channel: 'slack', by, decision })
    await closeMessage(o.slack, payload.channel?.id, payload.message?.ts, decision === 'approve' ? `Approved by <@${by}>` : `Rejected by <@${by}>`, r)
    return { status: 200 }
  }

  if (payload.type === 'view_submission' && payload.view?.callback_id === 'review_change') {
    const meta = JSON.parse(payload.view.private_metadata)
    const vals = payload.view.state?.values ?? {}
    const parsed = parseChanges(vals.changes?.v?.value ?? '')
    if (!Object.keys(parsed.changes).length) return { status: 200, body: { response_action: 'errors', errors: { changes: 'Write at least one correction, for example qty = 20' } } }
    const r = await o.dispatcher.respond({ tenantId: meta.t, reviewId: meta.r, channel: 'slack', by, decision: 'change', changes: parsed.changes, comment: [vals.comment?.v?.value, parsed.comment].filter(Boolean).join(' ') || undefined })
    await closeMessage(o.slack, meta.c, meta.ts, `Approved with changes by <@${by}>`, r)
    return { status: 200 }
  }
  return { status: 200 }
}

async function closeMessage(slack: SlackChannel, channel: string | undefined, ts: string | undefined, text: string, r: { ok: boolean; message: string }) {
  if (!channel || !ts) return
  try {
    await slack.api('chat.update', { channel, ts, text, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: r.ok ? text : `${r.message}` } }] })
  } catch {
    /* the answer is already recorded; a failed cosmetic update must not fail the request */
  }
}

// =================================================================== Email
/** Email through any mail connection (`POST /send`, see `mailHttp` and `gmailMailHttp`). Buttons are signed links to a confirm page. */
export class EmailChannel implements ReviewChannel {
  readonly kind = 'email'
  constructor(private mail: Http) {}
  async send(m: ReviewMessage) {
    const subject = `${prefix(m.step.kind)}Review needed: ${m.review.question}`.slice(0, 200)
    const text = `${m.review.question}\n\n${m.summary}\n\nApprove: ${m.links.approve}\nChange: ${m.links.change}\nReject: ${m.links.reject}\n`
    const btn = (href: string, label: string) => `<a href="${href}" style="display:inline-block;padding:10px 16px;margin-right:8px;border:1px solid #111;color:#111;text-decoration:none">${label}</a>`
    const html = `<p>${esc(m.review.question)}</p><pre style="white-space:pre-wrap;background:#f3f3f3;padding:12px">${esc(m.summary)}</pre><p>${btn(m.links.approve, 'Approve')}${btn(m.links.change, 'Change')}${btn(m.links.reject, 'Reject')}</p>`
    const r = await this.mail.request({ method: 'POST', url: '/send', body: { to: m.step.to, subject, text, html }, idempotencyKey: `review:${m.review.id}:${m.step.kind}:${m.step.to}:${m.step.afterMinutes}` })
    if (r.status >= 300) throw new Error(`email send failed: ${r.status}`)
    return { externalId: (r.body as any)?.messageId }
  }
}
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

// =================================================================== WhatsApp
/**
 * WhatsApp Business Cloud API (Meta). Send: POST https://graph.facebook.com/{version}/{phone-number-id}/messages
 * with `Authorization: Bearer`. A reply-button message allows at most 3 buttons, titles up to 20 characters, ids up to
 * 256, body up to 1,024 characters, which fits Approve / Change / Reject exactly. Free-form and interactive
 * messages only reach a person who wrote to the business in the last 24 hours; outside that window only an approved
 * template message can be sent (Meta's template documentation), so `template` is the fallback and is used first when
 * `alwaysTemplate` is set. The template needs three quick-reply buttons; their payloads carry the same ids.
 * Webhook: GET verification echoes `hub.challenge` when `hub.verify_token` matches; POST bodies carry
 * `X-Hub-Signature-256: sha256=<HMAC-SHA256 of the raw body with the app secret>`. Meta retries failed deliveries for
 * up to 7 days, so handlers are idempotent. A tap arrives as `interactive.button_reply` (id, title).
 */
export interface WhatsAppTemplate {
  name: string
  language: string
}
export class WhatsAppChannel implements ReviewChannel {
  readonly kind = 'whatsapp'
  constructor(private http: Http, private o: { template?: WhatsAppTemplate; alwaysTemplate?: boolean } = {}) {}

  static http(o: { token: string; phoneNumberId: string; version?: string }, deps: Deps = {}): Http {
    return createRestHttp({ ...deps, baseUrl: `https://graph.facebook.com/${o.version ?? 'v21.0'}/${encodeURIComponent(o.phoneNumberId)}`, auth: { type: 'bearer', token: o.token }, userAgent: 'CodeHandsAI/0.1' })
  }

  async send(m: ReviewMessage) {
    const ids = { approve: `rv:approve:${m.review.id}`, change: `rv:change:${m.review.id}`, reject: `rv:reject:${m.review.id}` }
    const body = `${prefix(m.step.kind)}${m.review.question}\n\n${summarize(m.review.data, 700)}`.slice(0, 1024)
    const interactive = {
      messaging_product: 'whatsapp', recipient_type: 'individual', to: m.step.to, type: 'interactive',
      interactive: { type: 'button', body: { text: body }, action: { buttons: [
        { type: 'reply', reply: { id: ids.approve, title: 'Approve' } },
        { type: 'reply', reply: { id: ids.change, title: 'Change' } },
        { type: 'reply', reply: { id: ids.reject, title: 'Reject' } },
      ] } },
    }
    const template = this.o.template && {
      messaging_product: 'whatsapp', to: m.step.to, type: 'template',
      template: { name: this.o.template.name, language: { code: this.o.template.language }, components: [
        { type: 'body', parameters: [{ type: 'text', text: m.review.question.slice(0, 200) }, { type: 'text', text: summarize(m.review.data, 500).replace(/\s+/g, ' ') }] },
        ...(['approve', 'change', 'reject'] as const).map((k, index) => ({ type: 'button', sub_type: 'quick_reply', index: String(index), parameters: [{ type: 'payload', payload: ids[k] }] })),
      ] },
    }
    const first = this.o.alwaysTemplate && template ? template : interactive
    let r = await this.http.request({ method: 'POST', url: '/messages', body: first })
    // outside the 24 hour window Meta refuses a free-form message; retry once as a template
    if (r.status >= 400 && first === interactive && template && /re-?engagement|24/i.test(JSON.stringify(r.body))) r = await this.http.request({ method: 'POST', url: '/messages', body: template })
    if (r.status >= 300) throw new Error(`whatsapp send failed: ${r.status} ${JSON.stringify((r.body as any)?.error?.message ?? r.body).slice(0, 200)}`)
    return { externalId: (r.body as any)?.messages?.[0]?.id, state: { change: 'pending-tap' } }
  }
}

export function verifyWhatsAppChallenge(q: Record<string, string | undefined>, verifyToken: string): string | undefined {
  return q['hub.mode'] === 'subscribe' && q['hub.verify_token'] && eqSafe(q['hub.verify_token'], verifyToken) ? q['hub.challenge'] : undefined
}
export function verifyWhatsAppSignature(appSecret: string, header: string | undefined, rawBody: string): boolean {
  return !!header && header.startsWith('sha256=') && eqSafe(header.slice(7), hmacHex(appSecret, rawBody))
}

/**
 * Handles a WhatsApp webhook POST. A tap on Approve or Reject answers at once. A tap on Change records that this
 * number now owes corrections (stored on the delivery row) and asks for them; the next text from that number is read
 * as the corrections and approves with them. Returns the replies to send, so the caller owns the HTTP side.
 */
export async function handleWhatsAppWebhook(o: { dispatcher: ReviewDispatcher; root: DatabaseRoot; http: Http; appSecret: string; rawBody: string; signature: string | undefined }): Promise<{ status: number; handled: number }> {
  if (!verifyWhatsAppSignature(o.appSecret, o.signature, o.rawBody)) return { status: 401, handled: 0 }
  const body = JSON.parse(o.rawBody)
  let handled = 0
  const say = (to: string, text: string) => o.http.request({ method: 'POST', url: '/messages', body: { messaging_product: 'whatsapp', to, type: 'text', text: { body: text } } }).catch(() => undefined)
  for (const e of body.entry ?? []) for (const c of e.changes ?? []) for (const msg of c.value?.messages ?? []) {
    const from = msg.from as string
    const btn = msg.interactive?.button_reply?.id ?? msg.button?.payload
    if (typeof btn === 'string' && btn.startsWith('rv:')) {
      const [, action, ...rest] = btn.split(':')
      const reviewId = rest.join(':')
      const tenantId = (await o.root.query<{ tenant_id: string }>('select tenant_id from reviews where id = $1', [reviewId]))[0]?.tenant_id
      if (!tenantId) continue
      if (action === 'change') {
        await o.root.forTenant(tenantId).query(`update review_deliveries set state = state || '{"awaitingChange": true}'::jsonb where review_id = $1 and channel = 'whatsapp' and recipient = $2`, [reviewId, from])
        await say(from, 'Send the corrections as one message, for example: qty = 20. I will approve with them.')
      } else {
        const r = await o.dispatcher.respond({ tenantId, reviewId, channel: 'whatsapp', by: from, decision: action === 'reject' ? 'reject' : 'approve' })
        await say(from, r.message)
      }
      handled++
    } else if (msg.type === 'text' && msg.text?.body) {
      // a text from someone who tapped Change
      const rows = await findAwaiting(o.root, from)
      if (!rows) continue
      const parsed = parseChanges(msg.text.body)
      if (!Object.keys(parsed.changes).length) {
        await say(from, 'I could not read corrections in that. Use lines like: qty = 20')
        continue
      }
      const r = await o.dispatcher.respond({ tenantId: rows.tenantId, reviewId: rows.reviewId, channel: 'whatsapp', by: from, decision: 'change', changes: parsed.changes, comment: parsed.comment })
      await o.root.forTenant(rows.tenantId).query(`update review_deliveries set state = state || '{"awaitingChange": false}'::jsonb where review_id = $1 and channel = 'whatsapp' and recipient = $2`, [rows.reviewId, from])
      await say(from, r.message)
      handled++
    }
  }
  return { status: 200, handled }
}

async function findAwaiting(root: DatabaseRoot, from: string): Promise<{ tenantId: string; reviewId: string } | undefined> {
  // row level security hides other tenants, so ask through the root handle with an explicit join
  const r = await root.query(`select tenant_id, review_id from review_deliveries where channel = 'whatsapp' and recipient = $1 and (state->>'awaitingChange') = 'true' order by sent_at desc limit 1`, [from])
  return r[0] ? { tenantId: r[0].tenant_id, reviewId: r[0].review_id } : undefined
}
