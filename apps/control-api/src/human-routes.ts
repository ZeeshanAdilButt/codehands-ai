import type { Context, Hono } from 'hono'
import { escapeHtml, page, parseChanges, signLink, summarize, verifyLink, type LinkPayload, type ReviewDispatcher } from '@ap/connectors'
import { DECISIONS, type AnswerLinks, type Choice, type ReviewAnswers, type ReviewNoticeService } from '@ap/services'

/**
 * Public endpoints for people answering outside the console. None of them uses the console's API key: each one proves
 * itself in its own way (a signed link), the person is checked again, and an answer is only ever the same
 * `answerReview` call the console makes.
 */

/** Why an address people outside are given cannot work, or nothing. */
export function outsideProblem(publicUrl: string): string | undefined {
  const ok = URL.canParse(publicUrl) && new URL(publicUrl).protocol === 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(publicUrl).hostname)
  return ok ? undefined : 'nobody outside this computer can reach it: set AP_PUBLIC_URL to the public https address of the server'
}

/** Signed links, one per address: `AP_LINK_SECRET` signs them. No table: a review can be answered once. */
export function answerLinks(o: { secret?: string; publicUrl: string; mailConfigured: boolean; answers: ReviewAnswers; now?: () => Date }) {
  const secret = o.secret && o.secret.length >= 32 ? o.secret : undefined
  const now = () => o.now?.() ?? new Date()
  const unavailable = () => {
    if (!secret) return 'set AP_LINK_SECRET (at least 32 random characters) where the server runs'
    if (!o.mailConfigured) return 'no mail server is set up (SMTP_URL)'
    return outsideProblem(o.publicUrl)
  }
  const links: AnswerLinks = {
    unavailable,
    url: async (t, r, to, expires) => {
      if (unavailable() || (await o.answers.refusal(t, to))) return undefined
      return `${o.publicUrl.replace(/\/+$/, '')}/hr/${signLink(secret!, { t, r, to, e: Math.floor(expires.getTime() / 1000) })}`
    },
  }
  return {
    ...links,
    read: (token: string): LinkPayload | undefined => (unavailable() ? undefined : verifyLink(secret!, token, Math.floor(now().getTime() / 1000))),
  }
}

const HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
}

const LABELS: Record<Choice, string> = { approve: 'Approve', change: 'Approve with corrections', reject: 'Reject' }

export function mountHumanRoutes(app: Hono<any>, p: { links: ReturnType<typeof answerLinks>; answers: ReviewAnswers; reviewNotices: ReviewNoticeService; consoleUrl: string }) {
  const show = (c: Context, status: 200 | 400 | 403, title: string, body: string) => c.html(page(escapeHtml(title), body), status, HEADERS)
  /** One line and the way to the console: no data and no name. */
  const closed = (c: Context, status: 200 | 403, title: string, line: string) => show(c, status, title, `<p>${line}</p><p><a href="${escapeHtml(p.consoleUrl)}">Open the console</a></p>`)
  const notValid = (c: Context) => closed(c, 403, 'Link not valid', 'This link does not work: it is wrong, has expired or was turned off.')

  /** The token's review for its address, checked now: signature and expiry, the switch, the list, the member. */
  const check = async (token: string) => {
    const link = p.links.read(token)
    if (!link?.to) return { link: undefined }
    const settings = await p.reviewNotices.linksFor(link.t)
    if (!settings.on || !settings.emails.includes(link.to)) return { link, refused: 'off' as const }
    const found = await p.answers.open(link.t, link.r, link.to)
    return { link: link as LinkPayload & { to: string }, ...found }
  }

  app.get('/hr/:token', async (c) => {
    // nothing changes on GET: mail scanners open links
    const token = c.req.param('token')
    const x = await check(token)
    if (!('review' in x)) return 'refused' in x && x.refused === 'answered' ? closed(c, 200, 'Already answered', 'This review was already answered.') : notValid(c)
    const { review, link } = x
    const buttons = review.choices.map((k) => `<button type="submit" name="decision" value="${k}">${LABELS[k]}</button>`).join(' ')
    const form = review.choices.length
      ? `<form method="post" action="/hr/${escapeHtml(token)}">
<label>Comment (optional)<input name="comment"></label>
${review.choices.includes('change') ? '<label>Corrections, as <code>field = value</code> lines or JSON<textarea name="changes" rows="6"></textarea></label>' : ''}
${buttons}</form>`
      : `<p><a href="${escapeHtml(p.consoleUrl)}">This review can only be answered in the console.</a></p>`
    return show(c, 200, review.question, `<p>${escapeHtml(review.workspace)}, ${escapeHtml(review.workflow ?? 'a workflow')}, step ${escapeHtml(review.step)}</p>
<pre>${escapeHtml(summarize(review.data, 4000))}</pre>
<p>Answering as ${escapeHtml(link.to)}. The link works until ${new Date(link.e * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC.</p>
${form}`)
  })

  app.post('/hr/:token', async (c) => {
    const x = await check(c.req.param('token'))
    if (!x.link?.to) return notValid(c)
    const { t, r, to } = x.link as LinkPayload & { to: string }
    if (!('review' in x)) {
      // repeat clicks do not fill the log; someone who may no longer answer is written down
      if (x.refused === 'answered') return closed(c, 200, 'Already answered', 'This review was already answered.')
      if (x.refused !== 'gone' && x.refused !== 'closed') await p.answers.refused(t, r, to, { via: 'email-link', reason: x.refused! })
      return notValid(c)
    }
    const form = Object.fromEntries(new URLSearchParams(await c.req.text())) as Record<string, string>
    const choice = x.review.choices.find((k) => k === form.decision)
    if (!choice) return show(c, 400, 'Not done', '<p>Choose one of the buttons on the page.</p>')
    const parsed = parseChanges(choice === 'change' ? (form.changes ?? '') : '')
    if (choice === 'change' && !Object.keys(parsed.changes).length) return show(c, 400, 'Not done', '<p>Write at least one correction, for example <code>qty = 20</code>, and go back to try again.</p>')
    try {
      await p.answers.answer(t, r, { decision: DECISIONS[choice], by: to, comment: [form.comment, parsed.comment].filter(Boolean).join(' ') || undefined, changes: choice === 'change' ? parsed.changes : undefined }, { via: 'email-link' })
    } catch (e) {
      if ((e as { kind?: string }).kind === 'conflict') return closed(c, 200, 'Already answered', 'This review was already answered or closed.')
      throw e
    }
    return closed(c, 200, 'Thank you', choice === 'reject' ? 'Rejected. The run continues on the rejected path.' : 'Approved. The run continues.')
  })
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
