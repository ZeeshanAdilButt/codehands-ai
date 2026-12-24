import { createHmac, timingSafeEqual } from 'node:crypto'
import { workingValue, type Database, type DatabaseRoot, type HumanAnswer } from '@ap/ports'

/**
 * Reviews that reach people outside the console (docs/open-source.md section 10: "humans as a tool call").
 *
 * The Review box already pauses the run and writes a row in `reviews`. This module does the rest:
 * it sends that review to a Slack channel or person, an email address or a WhatsApp number, with Approve,
 * Change and Reject, sends reminders, escalates to someone else, and turns the answer into the same
 * `answerReview` call the console uses. Answers are checked (signed links, Slack and Meta signatures)
 * and idempotent: a second tap on a different channel does nothing.
 */

export type Decision = 'approve' | 'change' | 'reject'

export interface ReviewRow {
  id: string
  runId: string
  nodeId: string
  workflow: string | null
  question: string
  data: unknown
  options: string[] | null
  askedAt: Date
}

export interface RouteStep {
  /** Minutes after the review was asked. 0 is the first message. */
  afterMinutes: number
  kind: 'ask' | 'remind' | 'escalate'
  channel: string
  /** Slack channel or user id, email address, WhatsApp number in international format. */
  to: string
}

export interface ReviewMessage {
  tenantId: string
  review: ReviewRow
  step: RouteStep
  /** Signed links for channels that use links (email). */
  links: { open: string; approve: string; change: string; reject: string }
  /** Short text of the data to look at. */
  summary: string
}

export interface ReviewChannel {
  kind: string
  send(m: ReviewMessage): Promise<{ externalId?: string; state?: Record<string, unknown> }>
}

export interface AnswerSink {
  (tenantId: string, reviewId: string, answer: HumanAnswer): Promise<unknown>
}

// ------------------------------------------------------------------ tokens

export interface LinkPayload {
  t: string
  r: string
  /** expiry, epoch seconds */
  e: number
}

/** Signed, expiring token for a review link. It names the tenant and the review, nothing else. */
export function signLink(secret: string, p: LinkPayload): string {
  const body = Buffer.from(JSON.stringify(p)).toString('base64url')
  const sig = createHmac('sha256', secret).update(body).digest('base64url')
  return `${body}.${sig}`
}
export function verifyLink(secret: string, token: string, nowSec = Math.floor(Date.now() / 1000)): LinkPayload | undefined {
  const [body, sig] = token.split('.')
  if (!body || !sig) return undefined
  const want = createHmac('sha256', secret).update(body).digest()
  let got: Buffer
  try {
    got = Buffer.from(sig, 'base64url')
  } catch {
    return undefined
  }
  if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as LinkPayload
    return p.e >= nowSec ? p : undefined
  } catch {
    return undefined
  }
}

// ------------------------------------------------------------------ text helpers

/** Corrections typed by a person: a JSON object, or lines like `qty = 20` and `customerName: Acme`. */
export function parseChanges(text: string): { changes: Record<string, unknown>; comment?: string } {
  const t = text.trim()
  if (!t) return { changes: {} }
  if (t.startsWith('{')) {
    try {
      const o = JSON.parse(t)
      if (o && typeof o === 'object' && !Array.isArray(o)) return { changes: o }
    } catch {
      /* fall through to lines */
    }
  }
  const changes: Record<string, unknown> = {}
  const rest: string[] = []
  for (const line of t.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][\w.]*)\s*[:=]\s*(.+?)\s*$/.exec(line)
    if (!m) {
      if (line.trim()) rest.push(line.trim())
      continue
    }
    let v: unknown = m[2]
    try {
      v = JSON.parse(m[2])
    } catch {
      /* keep the text */
    }
    changes[m[1]] = v
  }
  return { changes, comment: rest.length ? rest.join(' ') : undefined }
}

export function summarize(data: unknown, max = 1500): string {
  let s: string
  try {
    s = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
  } catch {
    s = String(data)
  }
  return s.length > max ? `${s.slice(0, max)}\n... (${s.length - max} more characters, open the console)` : s
}

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

// ------------------------------------------------------------------ the dispatcher

export interface DispatcherOptions {
  root: DatabaseRoot
  channels: ReviewChannel[]
  answer: AnswerSink
  /** Secret for signing links. */
  linkSecret: string
  /** Public base URL of the control API, for links. */
  baseUrl: string
  linkTtlHours?: number
  now?: () => Date
  executionKey?: Buffer
  /** Who may answer. Called with the channel and the person's id (Slack user id, email, phone). Default: anyone who has the signed link or is in the chat the message went to. */
  authorize?: (a: { tenantId: string; reviewId: string; channel: string; by: string }) => Promise<boolean> | boolean
}

export class ReviewDispatcher {
  private channels: Map<string, ReviewChannel>
  constructor(private o: DispatcherOptions) {
    this.channels = new Map(o.channels.map((c) => [c.kind, c]))
  }
  private now() {
    return this.o.now ? this.o.now() : new Date()
  }

  async setRoute(tenantId: string, r: { name: string; workflow?: string; nodeId?: string; steps: RouteStep[]; allowedUsers?: string[] }) {
    for (const s of r.steps) if (!this.channels.has(s.channel)) throw new Error(`route "${r.name}": no channel "${s.channel}" is set up`)
    await this.o.root.forTenant(tenantId).query(
      `insert into review_routes (tenant_id, name, workflow, node_id, steps, allowed_users) values ($1,$2,$3,$4,$5::jsonb,$6::jsonb)
       on conflict (tenant_id, name) do update set workflow = excluded.workflow, node_id = excluded.node_id, steps = excluded.steps, allowed_users = excluded.allowed_users`,
      [tenantId, r.name, r.workflow ?? null, r.nodeId ?? null, JSON.stringify(r.steps), r.allowedUsers ? JSON.stringify(r.allowedUsers) : null],
    )
  }

  private async openReviews(db: Database, tenantId: string): Promise<ReviewRow[]> {
    const rows = await db.query(`select id, run_id, node_id, workflow, question, data, private_data, options, asked_at from reviews where status = 'asked' order by asked_at`)
    return rows.map((r) => ({ id: r.id, runId: r.run_id, nodeId: r.node_id, workflow: r.workflow, question: r.question, data: workingValue([tenantId, r.id, 'data'], r.data, r.private_data, this.o.executionKey), options: r.options, askedAt: new Date(r.asked_at) }))
  }

  private routeFor(routes: any[], r: { workflow: string | null; nodeId: string }) {
    // most specific wins: workflow and node, then workflow, then any
    const score = (x: any) => (x.workflow && x.workflow === r.workflow ? 2 : 0) + (x.node_id && x.node_id === r.nodeId ? 1 : 0)
    return routes
      .filter((x) => (!x.workflow || x.workflow === r.workflow) && (!x.node_id || x.node_id === r.nodeId))
      .sort((a, b) => score(b) - score(a))[0] as { steps: RouteStep[]; allowed_users?: string[] | null } | undefined
  }

  /** One pass: send every step that is due and not yet sent. Safe to run often and from several workers. */
  async tick(tenantId: string): Promise<{ sent: number; failed: number }> {
    const db = this.o.root.forTenant(tenantId)
    const routes = await db.query(`select * from review_routes where enabled`)
    if (!routes.length) return { sent: 0, failed: 0 }
    const now = this.now()
    let sent = 0
    let failed = 0
    for (const r of await this.openReviews(db, tenantId)) {
      const route = this.routeFor(routes, r)
      if (!route) continue
      const done = new Set((await db.query<{ step: number }>('select step from review_deliveries where review_id = $1', [r.id])).map((x) => x.step))
      const minutes = (now.getTime() - r.askedAt.getTime()) / 60_000
      for (const [i, step] of route.steps.entries()) {
        if (done.has(i) || step.afterMinutes > minutes) continue
        const ch = this.channels.get(step.channel)
        // claim the step first: a second worker that loses the race inserts nothing and sends nothing
        const claim = await db.query(
          `insert into review_deliveries (tenant_id, review_id, step, kind, channel, recipient, status) values ($1,$2,$3,$4,$5,$6,'sending') on conflict do nothing returning step`,
          [tenantId, r.id, i, step.kind, step.channel, step.to],
        )
        if (!claim.length) continue
        try {
          if (!ch) throw new Error(`no channel "${step.channel}"`)
          const out = await ch.send({ tenantId, review: r, step, links: this.links(tenantId, r.id), summary: summarize(r.data) })
          await db.query(`update review_deliveries set status = 'sent', external_id = $3, state = $4::jsonb where review_id = $1 and step = $2`, [r.id, i, out.externalId ?? null, JSON.stringify(out.state ?? {})])
          sent++
        } catch (e: any) {
          await db.query(`update review_deliveries set status = 'failed', error = $3 where review_id = $1 and step = $2`, [r.id, i, String(e?.message ?? e).slice(0, 500)])
          failed++
        }
      }
    }
    return { sent, failed }
  }

  links(tenantId: string, reviewId: string) {
    const exp = Math.floor(this.now().getTime() / 1000) + (this.o.linkTtlHours ?? 24 * 14) * 3600
    const token = signLink(this.o.linkSecret, { t: tenantId, r: reviewId, e: exp })
    const b = `${this.o.baseUrl.replace(/\/+$/, '')}/hr/${token}`
    return { open: b, approve: `${b}/approve`, change: `${b}/change`, reject: `${b}/reject` }
  }

  /** Deliveries sent for a review, for the console to show who was asked and when. */
  async deliveries(tenantId: string, reviewId: string) {
    return this.o.root.forTenant(tenantId).query('select step, kind, channel, recipient, status, error, sent_at from review_deliveries where review_id = $1 order by step', [reviewId])
  }

  /** The common path for every channel: check who, then answer. Returns what happened for the channel to show. */
  async respond(a: { tenantId: string; reviewId: string; channel: string; by: string; decision: Decision; comment?: string; changes?: Record<string, unknown> }): Promise<{ ok: boolean; message: string; alreadyAnswered?: boolean }> {
    const db = this.o.root.forTenant(a.tenantId)
    const rev = (await db.query('select id, status, answer, answered_by, workflow, node_id from reviews where id = $1', [a.reviewId]))[0]
    if (!rev) return { ok: false, message: 'This review does not exist any more.' }
    if (rev.status === 'answered') return { ok: true, alreadyAnswered: true, message: `Already answered${rev.answered_by ? ` by ${rev.answered_by}` : ''}.` }
    if (this.o.authorize && !(await this.o.authorize({ tenantId: a.tenantId, reviewId: a.reviewId, channel: a.channel, by: a.by }))) return { ok: false, message: 'You are not allowed to answer this review.' }
    const route = this.routeFor(await db.query('select * from review_routes where enabled'), { workflow: rev.workflow, nodeId: rev.node_id })
    if (route?.allowed_users && !(route.allowed_users as string[]).includes(a.by)) return { ok: false, message: 'You are not on the list of people who may answer this review.' }
    const decision = a.decision === 'reject' ? 'rejected' : 'approved'
    try {
      await this.o.answer(a.tenantId, a.reviewId, { decision, by: `${a.channel}:${a.by}`, comment: a.comment, changes: a.decision === 'change' && a.changes && Object.keys(a.changes).length ? a.changes : undefined })
    } catch (e) {
      // someone else answered between the check above and now
      if ((e as { kind?: string }).kind === 'conflict') return { ok: true, alreadyAnswered: true, message: 'Already answered by someone else.' }
      throw e
    }
    return { ok: true, message: decision === 'approved' ? (a.decision === 'change' ? 'Approved with your changes. The run continues.' : 'Approved. The run continues.') : 'Rejected. The run continues on the rejected path.' }
  }

  // ---- the signed link pages (email) ----

  /** GET shows a page with a form. Nothing changes on GET, so mail scanners that open links do no harm. */
  async linkPage(token: string, action?: Decision): Promise<{ status: number; html: string }> {
    const p = verifyLink(this.o.linkSecret, token, Math.floor(this.now().getTime() / 1000))
    if (!p) return { status: 403, html: page('Link not valid', '<p>This link is wrong or has expired. Open the review in the console instead.</p>') }
    const rev = (await this.o.root.forTenant(p.t).query('select question, data, private_data, status from reviews where id = $1', [p.r]))[0]
    if (!rev) return { status: 404, html: page('Not found', '<p>This review does not exist any more.</p>') }
    if (rev.status === 'answered') return { status: 200, html: page('Already answered', '<p>Someone already answered this review.</p>') }
    const revData = workingValue([p.t, p.r, 'data'], rev.data, rev.private_data, this.o.executionKey)
    const label = action === 'approve' ? 'Approve' : action === 'reject' ? 'Reject' : 'Approve with changes'
    const changeField = action === 'change' ? `<label>Corrections, as <code>field = value</code> lines or JSON<textarea name="changes" rows="6"></textarea></label>` : ''
    return {
      status: 200,
      html: page(
        escapeHtml(rev.question ?? 'Review'),
        `<pre>${escapeHtml(summarize(revData, 4000))}</pre>
<form method="post" action="/hr/${escapeHtml(token)}/${action ?? 'approve'}">
${changeField}<label>Comment (optional)<input name="comment"></label>
<label>Your name or email<input name="by" required></label>
<button type="submit">${label}</button></form>`,
      ),
    }
  }

  async linkSubmit(token: string, action: Decision, form: Record<string, string>): Promise<{ status: number; html: string }> {
    const p = verifyLink(this.o.linkSecret, token, Math.floor(this.now().getTime() / 1000))
    if (!p) return { status: 403, html: page('Link not valid', '<p>This link is wrong or has expired.</p>') }
    const by = (form.by ?? '').trim()
    if (!by) return { status: 400, html: page('Missing name', '<p>Please give your name or email.</p>') }
    const parsed = parseChanges(form.changes ?? '')
    const r = await this.respond({ tenantId: p.t, reviewId: p.r, channel: 'email', by, decision: action, comment: [form.comment, parsed.comment].filter(Boolean).join(' ') || undefined, changes: parsed.changes })
    return { status: r.ok ? 200 : 403, html: page(r.ok ? 'Thank you' : 'Not done', `<p>${escapeHtml(r.message)}</p>`) }
  }
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font:16px system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}pre{background:#f3f3f3;padding:1rem;overflow:auto;white-space:pre-wrap}label{display:block;margin:1rem 0}textarea,input{display:block;width:100%;box-sizing:border-box;padding:.5rem;margin-top:.25rem;font:inherit}button{padding:.6rem 1.2rem;font:inherit}</style></head><body><h1>${title}</h1>${body}</body></html>`
}
