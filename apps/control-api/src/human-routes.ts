import type { Context, Hono } from 'hono'
import { changeDialog, dataRows, escapeHtml, fieldLabel, page, parseChanges, reviewBlocks, signLink, slackApi, slackHttp, slackLine, summarize, verifyLink, verifySlackSignature, type LinkPayload } from '@ap/connectors'
import type { FetchFn } from '@ap/connectors'
import { choicesFor, DECISIONS, type AnswerLinks, type Choice, type ReviewAnswers, type ReviewNoticeService, type ReviewToAnswer, type SlackSender } from '@ap/services'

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
      if (unavailable() || 'refused' in (await o.answers.open(t, r, to))) return undefined
      return `${o.publicUrl.replace(/\/+$/, '')}/hr/${signLink(secret!, { t, r, to, e: Math.floor(expires.getTime() / 1000) })}`
    },
  }
  return {
    ...links,
    read: (token: string): LinkPayload | undefined => (unavailable() ? undefined : verifyLink(secret!, token, Math.floor(now().getTime() / 1000))),
  }
}

/** Posting review messages. Slack calls back on the workspace's own address. */
export function slackSender(o: { publicUrl: string; fetch?: FetchFn }): SlackSender {
  return {
    url: (t) => `${o.publicUrl.replace(/\/+$/, '')}/hooks/slack/${encodeURIComponent(t)}`,
    unavailable: () => outsideProblem(o.publicUrl),
    post: async (token, channel, m) => {
      const blocks = m.reviewId ? reviewBlocks({ tenantId: m.tenantId, reviewId: m.reviewId, title: m.title, data: summarize(m.data, 20_000), choices: choicesFor(m.options ?? [], m.need) }) : slackLine(m.title)
      await slackApi(slackHttp(token, { fetch: o.fetch }), 'chat.postMessage', { channel, text: m.title, blocks })
    },
  }
}

const HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
}

const COUNTED = 'Your yes is counted. One more person has to approve before the run continues.'
const VOTED = 'You already answered. One more person has to approve before the run continues.'
const LABELS: Record<Choice, string> = { approve: 'Approve', change: 'Approve with corrections', reject: 'Reject' }

export function mountHumanRoutes(app: Hono<any>, p: { links: ReturnType<typeof answerLinks>; answers: ReviewAnswers; reviewNotices: ReviewNoticeService; consoleUrl: string; connectorFetch?: FetchFn; now?: () => Date }) {
  mountSlack(app, p)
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

  const fieldsOf = (data: unknown) => (data && typeof data === 'object' && !Array.isArray(data) ? Object.keys(data) : [])

  /** The review with its form. After a mistake it comes back with the reason and with what was typed. */
  const form = (c: Context, token: string, review: ReviewToAnswer, link: LinkPayload & { to: string }, typed: Record<string, string> = {}, problem?: string) => {
    // the comment is a textarea and the first button does nothing, so pressing Enter never answers
    const buttons = review.choices.map((k) => `<button type="submit" name="decision" value="${k}">${LABELS[k]}</button>`).join(' ')
    const first = fieldsOf(review.data)[0]
    const hours = Math.floor((link.e * 1000 - (p.now?.() ?? new Date()).getTime()) / 3600_000)
    const left = hours >= 48 ? `${Math.floor(hours / 24)} more days` : `${Math.max(hours, 1)} more hours`
    // a textarea drops a first line break, so one is added for it to drop
    const kept = (v: string | undefined) => `\n${escapeHtml(v ?? '')}`
    const answer = review.choices.length
      ? `<form method="post" action="/hr/${escapeHtml(token)}"><button type="submit" disabled hidden></button>
<label>Comment (optional)<textarea name="comment" rows="2">${kept(typed.comment)}</textarea></label>
${review.choices.includes('change') ? `<label>What should change? One per line, for example <code>${escapeHtml(first ? fieldLabel(first) : 'qty')} = new value</code><textarea name="changes" rows="4">${kept(typed.changes)}</textarea></label>` : ''}
${buttons}</form>`
      : `<p><a href="${escapeHtml(p.consoleUrl)}">This review can only be answered in the console.</a></p>`
    return show(c, problem ? 400 : 200, review.question, `${problem ? `<p role="alert">${problem}</p>` : ''}<p>${escapeHtml(review.workspace)}, ${escapeHtml(review.workflow ?? 'a workflow')}, step ${escapeHtml(review.step)}</p>
${dataRows(review.data)}
<p>Answering as ${escapeHtml(link.to)}. The link works for ${left}.</p>
${answer}`)
  }

  app.get('/hr/:token', async (c) => {
    // nothing changes on GET: mail scanners open links
    const token = c.req.param('token')
    const x = await check(token)
    if ('refused' in x && x.refused === 'voted') return closed(c, 200, 'Already answered', VOTED)
    if (!('review' in x)) return 'refused' in x && x.refused === 'answered' ? closed(c, 200, 'Already answered', 'This review was already answered.') : notValid(c)
    return form(c, token, x.review, x.link)
  })

  app.post('/hr/:token', async (c) => {
    const x = await check(c.req.param('token'))
    if (!x.link?.to) return notValid(c)
    const { t, r, to } = x.link as LinkPayload & { to: string }
    if (!('review' in x)) {
      if (x.refused === 'voted') return closed(c, 200, 'Already answered', VOTED)
      // repeat clicks do not fill the log; someone who may no longer answer is written down
      if (x.refused === 'answered') return closed(c, 200, 'Already answered', 'This review was already answered.')
      if (x.refused !== 'gone' && x.refused !== 'closed') await p.answers.refused(t, r, to, { via: 'email-link', reason: x.refused! })
      return notValid(c)
    }
    const typed = Object.fromEntries(new URLSearchParams(await c.req.text())) as Record<string, string>
    const again = (problem: string) => form(c, c.req.param('token'), x.review, x.link, typed, problem)
    const choice = x.review.choices.find((k) => k === typed.decision)
    if (!choice) return again('Choose one of the buttons on the page.')
    const corrections = (typed.changes ?? '').replace(/\r\n/g, '\n').trim()
    if (choice === 'approve' && corrections) return again('You wrote corrections. Press Approve with corrections, or clear them.')
    const fields = fieldsOf(x.review.data)
    const parsed = parseChanges(choice === 'change' ? corrections : '', fields)
    // a correction replaces a field of the data: a name that is none of them would change nothing that counts
    if (Object.keys(parsed.changes).some((k) => !fields.includes(k))) {
      return again(fields.length ? `Only these can be corrected here: ${escapeHtml(fields.map(fieldLabel).join(', '))}. For anything else, use the console.` : 'This data cannot be corrected here. Use the console.')
    }
    for (const [k, v] of Object.entries(parsed.changes)) {
      // shown as yes or no, so read back as true or false
      if (typeof (x.review.data as Record<string, unknown>)[k] === 'boolean' && /^(yes|no)$/i.test(String(v))) parsed.changes[k] = /^yes$/i.test(String(v))
    }
    if (choice === 'change' && !Object.keys(parsed.changes).length) return again('Write at least one correction, then press Approve with corrections.')
    // a rejection keeps what was written in the corrections field as part of its comment
    const comment = [typed.comment?.replace(/\r\n/g, '\n'), choice === 'reject' ? corrections : parsed.comment].filter(Boolean).join(' ') || undefined
    let left: number | undefined
    try {
      ;({ left } = await p.answers.answer(t, r, { decision: DECISIONS[choice], by: to, comment, changes: choice === 'change' ? parsed.changes : undefined }, { via: 'email-link' }))
    } catch (e) {
      if ((e as { kind?: string }).kind === 'conflict') return closed(c, 200, 'Already answered', 'This review was already answered or closed.')
      throw e
    }
    if (left) return closed(c, 200, 'Thank you', COUNTED)
    return closed(c, 200, 'Thank you', choice === 'reject' ? 'Rejected. The run continues on the rejected path.' : 'Approved. The run continues.')
  })
}

/**
 * Slack's interactivity request, one address per workspace, checked with that workspace's signing secret. The person who
 * pressed is mapped to a member listed for the workspace and checked like every other outside answer. A refusal is shown
 * to that person only and leaves the message as it was.
 */
function mountSlack(app: Hono<any>, p: Parameters<typeof mountHumanRoutes>[1]) {
  app.post('/hooks/slack/:tenantId', async (c) => {
    const tenantId = c.req.param('tenantId')
    const config = await p.reviewNotices.slackSecrets(tenantId)
    const raw = await c.req.text()
    const nowSec = p.now ? Math.floor(p.now().getTime() / 1000) : undefined
    if (!config || !verifySlackSignature(config.signing, Object.fromEntries(c.req.raw.headers), raw, nowSec)) return c.json({ error: 'invalid or missing Slack signature' }, 401)
    let payload: any
    try {
      payload = JSON.parse(new URLSearchParams(raw).get('payload') ?? '{}')
    } catch {
      return c.json({ error: 'invalid Slack payload' }, 400)
    }
    const slack = slackHttp(config.token, { fetch: p.connectorFetch })
    // what Slack shows is a courtesy: the answer is recorded or refused whether or not it can be shown
    const say = (method: string, body: unknown) => slackApi(slack, method, body).catch(() => undefined)
    const user = String(payload.user?.id ?? '')
    const press = payload.type === 'block_actions' ? payload.actions?.[0] : undefined
    const submit = payload.type === 'view_submission' && payload.view?.callback_id === 'review_change' ? payload.view : undefined
    let at: { t: string; r: string; c?: string; ts?: string }
    if (press) at = { t: String(press.block_id ?? '').replace(/^review:/, ''), r: String(press.value ?? ''), c: payload.channel?.id, ts: payload.message?.ts }
    else if (submit) at = JSON.parse(submit.private_metadata)
    else return c.body(null, 200)
    // the signature is this workspace's: a message naming another one is ignored
    if (at.t !== tenantId || !at.r) return c.body(null, 200)

    const close = (text: string) => (at.c && at.ts ? say('chat.update', { channel: at.c, ts: at.ts, text, blocks: slackLine(text) }) : undefined)
    const tell = async (text: string) => {
      if (submit) return c.json({ response_action: 'errors', errors: { changes: text } })
      if (at.c) await say('chat.postEphemeral', { channel: at.c, user, text })
      return c.body(null, 200)
    }
    const email = config.users.find((u) => u.id === user)?.email
    const refuse = async (reason: string) => {
      await p.answers.refused(tenantId, at.r, email ?? `slack:${user}`, { via: 'slack', reason, slackUser: user })
      return tell('You cannot answer this review from Slack. Open the console instead.')
    }
    if (!email) return refuse('not-listed')
    const found = await p.answers.open(tenantId, at.r, email)
    if (!('review' in found)) {
      // the message stays as it is: the buttons are for the next person
      if (found.refused === 'voted') return tell(VOTED)
      if (found.refused !== 'answered' && found.refused !== 'closed') return refuse(found.refused)
      await close(found.refused === 'answered' ? 'Already answered.' : 'This review is closed.')
      return submit ? c.json({ response_action: 'clear' }) : c.body(null, 200)
    }
    const choice: Choice | undefined = submit ? 'change' : found.review.choices.find((k) => press.action_id === `review_${k}`)
    if (!choice || !found.review.choices.includes(choice)) return tell('This review can only be answered in the console.')
    if (press && choice === 'change') {
      await say('views.open', { trigger_id: payload.trigger_id, view: changeDialog(JSON.stringify(at)) })
      return c.body(null, 200)
    }
    const values = submit?.state?.values ?? {}
    const parsed = parseChanges(values.changes?.v?.value ?? '')
    if (submit && !Object.keys(parsed.changes).length) return c.json({ response_action: 'errors', errors: { changes: 'Write at least one correction, for example qty = 20' } })
    try {
      const { left } = await p.answers.answer(tenantId, at.r, { decision: DECISIONS[choice], by: email, comment: [values.comment?.v?.value, parsed.comment].filter(Boolean).join(' ') || undefined, changes: submit ? parsed.changes : undefined }, { via: 'slack', slackUser: user })
      if (left) return tell(COUNTED)
    } catch (e) {
      if ((e as { kind?: string }).kind !== 'conflict') throw e
      await close('Already answered.')
      return c.body(null, 200)
    }
    await close(`${choice === 'reject' ? 'Rejected' : choice === 'change' ? 'Approved with changes' : 'Approved'} by <@${user}>`)
    return c.body(null, 200)
  })
}
