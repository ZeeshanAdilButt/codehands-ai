import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Http } from '@ap/ports'
import type { Deps } from '../fetch.ts'
import { createRestHttp } from '../rest.ts'

const eqSafe = (a: string, b: string) => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** Slack signs what it sends: `v0=` + HMAC-SHA256 of `v0:{timestamp}:{raw body}`, refused when more than 5 minutes off. */
export function verifySlackSignature(signingSecret: string, headers: Record<string, string | undefined>, rawBody: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const h = (k: string) => headers[k] ?? headers[k.toLowerCase()]
  const ts = h('x-slack-request-timestamp')
  const sig = h('x-slack-signature')
  // a time that is not a number compares false with everything, so ask for the good case
  if (!ts || !sig || !(Math.abs(nowSec - Number(ts)) <= 300)) return false
  return eqSafe(`v0=${createHmac('sha256', signingSecret).update(`v0:${ts}:${rawBody}`).digest('hex')}`, sig)
}

/** The Slack web API with a bot token (`chat:write`). The address check applies, as to every outside call. */
export function slackHttp(token: string, deps: Deps = {}): Http {
  return createRestHttp({ ...deps, baseUrl: 'https://slack.com/api', auth: { type: 'bearer', token }, userAgent: 'CodeHandsAI/0.1' })
}

export async function slackApi(http: Http, method: string, body: unknown): Promise<any> {
  const r = await http.request({ method: 'POST', url: `/${method}`, body, headers: { 'content-type': 'application/json; charset=utf-8' } })
  const b: any = r.body
  if (r.status >= 300 || !b?.ok) throw new Error(`slack ${method} failed: ${b?.error ?? r.status}`)
  return b
}

const mrkdwn = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!)
const plain = (text: string) => ({ type: 'plain_text', text })
export const slackLine = (text: string) => [{ type: 'section', text: { type: 'mrkdwn', text } }]

/** Slack refuses a section over 3,000 characters. What does not fit is left out, and the message says so. */
const fit = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}\n... (cut here, open the console to see all of it)` : s)

/** A review as a message with its buttons. `choices` names the buttons that fit it. */
export function reviewBlocks(o: { tenantId: string; reviewId: string; title: string; data: string; choices: string[] }) {
  const buttons: Record<string, [string, string?]> = { approve: ['Approve', 'primary'], change: ['Change'], reject: ['Reject', 'danger'] }
  return [
    ...slackLine(fit(mrkdwn(o.title), 2800)),
    // escaped first, so the length is the one Slack counts
    ...slackLine('```' + fit(mrkdwn(o.data).replace(/```/g, "'''"), 2800) + '```'),
    ...(o.choices.length
      ? [{ type: 'actions', block_id: `review:${o.tenantId}`, elements: o.choices.map((c) => ({ type: 'button', ...(buttons[c][1] ? { style: buttons[c][1] } : {}), text: plain(buttons[c][0]), action_id: `review_${c}`, value: o.reviewId })) }]
      : []),
  ]
}

/** The dialog that takes corrections. `meta` comes back with the submission. */
export function changeDialog(meta: string) {
  return {
    type: 'modal',
    callback_id: 'review_change',
    private_metadata: meta,
    title: plain('Change and approve'),
    submit: plain('Approve with changes'),
    close: plain('Cancel'),
    blocks: [
      { type: 'input', block_id: 'changes', label: plain('Corrections (field = value lines, or JSON)'), element: { type: 'plain_text_input', action_id: 'v', multiline: true } },
      { type: 'input', block_id: 'comment', optional: true, label: plain('Comment'), element: { type: 'plain_text_input', action_id: 'v' } },
    ],
  }
}
