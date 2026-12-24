import { BadRequestError } from '@ap/core'
import { workingValue, type DatabaseRoot, type Http, type Mailer, type Vault, type WritableVault } from '@ap/ports'

/**
 * Tells reviewers that a run waits for them: an email to each address on the workspace's list, and a post to a Slack
 * incoming webhook. The message holds the workflow, the box and a link to the review in the console, and nothing from the
 * run itself. The link signs nobody in: answering goes through the console, with an account. When an owner turns it on, an
 * address that is a member also gets a signed link of its own that answers without signing in (see review-answers.ts).
 *
 * Each review is told once per recipient: a row is claimed before anything is sent, so two processes on one database do not
 * send twice. A send that failed is tried again a few times, and so is one that a stopped process left half done.
 */

const MAX_TRIES = 5
const RETRY_AFTER_MS = 5 * 60_000
/** A review is told about once, once more at half of its time, and once more when somebody else is named. Each has its own row. */
const ROUND = `case when v.escalated_at is not null then '#escalated' when v.reminded_at is not null then '#reminder' else '' end`
/** A notice still 'sending' after this long was left by a stopped process. Longer than a mail server is waited for. */
const STUCK_AFTER_MS = 15 * 60_000
/** The only environment variables a webhook may be read from, so this cannot be pointed at another secret. */
const ENV_NAME = /^AP_NOTIFY_[A-Z0-9_]{1,50}$/
const WEBHOOK = /^https:\/\/hooks\.slack(-gov)?\.com\//
const EMAIL = /^[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]+$/

export interface ReviewNoticeSettings {
  enabled: boolean
  emails: string[]
  /** Where the webhook is read from. The address itself is never given out. */
  slack: { configured: boolean; from: 'saved' | 'env' | null; envName?: string }
  /** False where the secret store is read only (a server that takes its secrets from the environment). */
  canStoreSecret: boolean
  /** Members may also answer from a link in the email, for this many hours. */
  answerLinks: boolean
  linkHours: number
  /** Why such a link cannot be sent on this server, or nothing. */
  answerLinksUnavailable?: string
  slackButtons: (SlackButtons & { ready: boolean }) | null
  /** The address to give the Slack app for this workspace. */
  slackRequestUrl: string
  /** Why Slack cannot reach this server, or nothing. */
  slackButtonsUnavailable?: string
}

export interface ReviewNoticePatch {
  enabled?: boolean
  emails?: string[]
  /** A webhook address to store as a secret. `null` or empty removes the webhook. */
  webhookUrl?: string | null
  /** Or the name of an environment variable (`AP_NOTIFY_...`) that holds it. */
  webhookEnv?: string | null
  answerLinks?: boolean
  linkHours?: number
  slackButtons?: SlackButtons | null
}

export interface TestResult {
  channel: 'email' | 'slack' | 'slack-buttons'
  to: string
  ok: boolean
  error?: string
}

interface Row {
  enabled: boolean
  emails: string[]
  slack_ref: string | null
  answer_links: boolean
  link_hours: number
  slack_buttons: SlackButtons | null
}

/** Buttons in a Slack channel. The two secrets are named, never stored here: AP_NOTIFY_ variables on the server. */
export interface SlackButtons {
  botEnv: string
  signingEnv: string
  channel: string
  /** Who may press them: the Slack member id and the address that person has here. */
  users: { id: string; email: string }[]
}

/** Signed links, made where the secret is (the control API). */
export interface AnswerLinks {
  /** Why they cannot be used on this server, or nothing. */
  unavailable(): string | undefined
  /** A link only for this address, or nothing when it may not answer. */
  url(tenantId: string, reviewId: string, to: string, expires: Date): Promise<string | undefined>
}

const writable = (v: Vault): v is WritableVault => typeof (v as WritableVault).set === 'function'

/** Posting to Slack, and the address Slack calls back, supplied by the control API. */
export interface SlackSender {
  url(tenantId: string): string
  unavailable(): string | undefined
  post(token: string, channel: string, m: { tenantId: string; reviewId?: string; title: string; data?: unknown; options?: string[]; need?: number }): Promise<void>
}

export class ReviewNoticeService {
  constructor(private root: DatabaseRoot, private deps: { mailer: Mailer; vault: Vault; http: Http; consoleUrl: string; now?: () => Date; links?: AnswerLinks; slack?: SlackSender; executionKey?: Buffer }) {}

  /** The buttons of this workspace with their secrets, or nothing when they are off or a secret is missing. */
  async slackSecrets(tenantId: string): Promise<(SlackButtons & { token: string; signing: string }) | undefined> {
    const b = (await this.row(tenantId)).slack_buttons
    if (!b) return undefined
    const token = (await this.deps.vault.get(b.botEnv))?.trim()
    const signing = (await this.deps.vault.get(b.signingEnv))?.trim()
    return token && signing ? { ...b, token, signing } : undefined
  }

  private checkButtons(b: SlackButtons): SlackButtons {
    for (const name of [b.botEnv, b.signingEnv]) if (!ENV_NAME.test(name)) throw new BadRequestError('the variable names must start with AP_NOTIFY_ and use capitals, digits and _')
    const channel = b.channel.trim()
    if (!/^[CGD#][A-Za-z0-9_-]{1,79}$/.test(channel)) throw new BadRequestError('give the channel id (it starts with C) or its #name')
    const users = b.users.map((u) => ({ id: u.id.trim(), email: u.email.trim().toLowerCase() }))
    if (!users.length || users.length > 50) throw new BadRequestError('list 1 to 50 people who may answer')
    if (users.some((u) => !/^[UW][A-Z0-9]{2,20}$/.test(u.id) || !EMAIL.test(u.email))) throw new BadRequestError('each person needs a Slack member id (it starts with U) and an email address')
    return { botEnv: b.botEnv, signingEnv: b.signingEnv, channel, users }
  }

  private now() {
    return this.deps.now ? this.deps.now() : new Date()
  }

  private async row(tenantId: string): Promise<Row> {
    const r = (await this.root.forTenant(tenantId).query<Row>('select enabled, emails, slack_ref, answer_links, link_hours, slack_buttons from review_notice_settings where tenant_id = $1', [tenantId]))[0]
    return r ?? { enabled: false, emails: [], slack_ref: null, answer_links: false, link_hours: 72, slack_buttons: null }
  }

  private savedRef(tenantId: string) {
    return `ws/${tenantId}/review-slack-webhook`
  }

  /** The webhook address, or nothing when none is set or what is stored there is not a Slack webhook. */
  async slackUrl(tenantId: string): Promise<string | undefined> {
    const ref = (await this.row(tenantId)).slack_ref
    const url = ref ? (await this.deps.vault.get(ref))?.trim() : undefined
    return url && WEBHOOK.test(url) ? url : undefined
  }

  async settings(tenantId: string): Promise<ReviewNoticeSettings> {
    const r = await this.row(tenantId)
    const from = r.slack_ref === null ? null : ENV_NAME.test(r.slack_ref) ? ('env' as const) : ('saved' as const)
    return {
      enabled: r.enabled,
      emails: r.emails,
      slack: { configured: !!(await this.slackUrl(tenantId)), from, ...(from === 'env' ? { envName: r.slack_ref! } : {}) },
      canStoreSecret: writable(this.deps.vault),
      answerLinks: r.answer_links,
      linkHours: r.link_hours,
      answerLinksUnavailable: this.deps.links ? this.deps.links.unavailable() : 'this server cannot send answer links',
      slackButtons: r.slack_buttons ? { ...r.slack_buttons, ready: !!(await this.slackSecrets(tenantId)) } : null,
      slackRequestUrl: this.deps.slack?.url(tenantId) ?? '',
      slackButtonsUnavailable: this.deps.slack ? this.deps.slack.unavailable() : 'this server cannot take Slack answers',
    }
  }

  /** What `answerLink` needs to know before it gives a link or honours one. */
  async linksFor(tenantId: string): Promise<{ on: boolean; emails: string[] }> {
    const r = await this.row(tenantId)
    return { on: r.answer_links, emails: r.emails }
  }

  async save(tenantId: string, patch: ReviewNoticePatch): Promise<ReviewNoticeSettings> {
    const cur = await this.row(tenantId)
    const emails = patch.emails ? [...new Set(patch.emails.map((e) => e.trim().toLowerCase()).filter(Boolean))] : cur.emails
    const wrong = emails.find((e) => !EMAIL.test(e))
    if (wrong) throw new BadRequestError(`"${wrong.slice(0, 80)}" is not an email address`)
    if (emails.length > 50) throw new BadRequestError('at most 50 addresses')

    const saved = this.savedRef(tenantId)
    const url = patch.webhookUrl?.trim()
    const envName = patch.webhookEnv?.trim()
    let ref = cur.slack_ref
    let store: string | undefined
    if (url) {
      if (!WEBHOOK.test(url)) throw new BadRequestError('that is not a Slack incoming webhook address; it starts with https://hooks.slack.com/')
      if (!writable(this.deps.vault)) throw new BadRequestError('this server cannot store secrets; put the webhook in an environment variable such as AP_NOTIFY_SLACK_WEBHOOK and give its name')
      store = url
      ref = saved
    } else if (envName) {
      if (!ENV_NAME.test(envName)) throw new BadRequestError('the variable name must start with AP_NOTIFY_ and use capitals, digits and _')
      const value = (await this.deps.vault.get(envName))?.trim()
      if (!value || !WEBHOOK.test(value)) throw new BadRequestError(`${envName} does not hold a Slack incoming webhook address on this server`)
      ref = envName
    } else if (patch.webhookUrl !== undefined || patch.webhookEnv !== undefined) {
      ref = null
    }

    const enabled = patch.enabled ?? cur.enabled
    const buttons = patch.slackButtons === undefined ? cur.slack_buttons : patch.slackButtons && this.checkButtons(patch.slackButtons)
    if (enabled && !emails.length && !ref && !buttons) throw new BadRequestError('there is nobody to tell: add an email address or a Slack webhook first')

    if (store) await (this.deps.vault as WritableVault).set(saved, store)
    const answerLinks = patch.answerLinks ?? cur.answer_links
    const linkHours = patch.linkHours ?? cur.link_hours
    if (!Number.isInteger(linkHours) || linkHours < 1 || linkHours > 168) throw new BadRequestError('a link lasts from 1 to 168 hours')

    // `enabled_at` moves only when it goes from off to on, so what already waited then is not sent all at once
    await this.root.forTenant(tenantId).query(
      `insert into review_notice_settings as s (tenant_id, enabled, enabled_at, emails, slack_ref, answer_links, link_hours, slack_buttons, updated_at)
       values ($1, $2, case when $2::boolean then now() end, $3::jsonb, $4, $5, $6, $7::jsonb, now())
       on conflict (tenant_id) do update set enabled = excluded.enabled,
         enabled_at = case when excluded.enabled and not s.enabled then now() else s.enabled_at end,
         emails = excluded.emails, slack_ref = excluded.slack_ref, answer_links = excluded.answer_links, link_hours = excluded.link_hours, slack_buttons = excluded.slack_buttons, updated_at = now()`,
      [tenantId, enabled, JSON.stringify(emails), ref, answerLinks, linkHours, buttons ? JSON.stringify(buttons) : null],
    )
    if (cur.slack_ref === saved && ref !== saved && writable(this.deps.vault)) await this.deps.vault.delete(saved)
    return this.settings(tenantId)
  }

  /** Who would be told now. A channel that cannot send at all (no mail server, no webhook value) is left out. */
  private async targets(tenantId: string, r: Row) {
    const slack = await this.slackUrl(tenantId)
    const buttons = this.deps.slack ? await this.slackSecrets(tenantId) : undefined
    return {
      slack,
      buttons,
      list: [
        ...(buttons ? [{ channel: 'slack-buttons' as const, to: buttons.channel }] : []),
        ...(this.deps.mailer.configured ? r.emails.map((to) => ({ channel: 'email' as const, to })) : []),
        ...(slack ? [{ channel: 'slack' as const, to: 'slack' }] : []),
      ],
    }
  }

  private async workspaceName(tenantId: string): Promise<string> {
    return (await this.root.query<{ name: string }>('select name from tenants where id = $1', [tenantId]))[0]?.name ?? tenantId
  }

  private base() {
    return this.deps.consoleUrl.replace(/\/+$/, '')
  }

  private link(tenantId: string, reviewId: string) {
    return `${this.base()}/#/review/${encodeURIComponent(reviewId)}?workspace=${encodeURIComponent(tenantId)}`
  }

  private async deliver(channel: 'email' | 'slack', to: string, slackUrl: string | undefined, m: { subject: string; lines: string[] }) {
    if (channel === 'email') {
      await this.deps.mailer.send({ to, subject: m.subject, text: m.lines.join('\n') })
      return
    }
    const r = await this.deps.http.request({ method: 'POST', url: slackUrl!, body: { text: m.lines.filter(Boolean).join('\n') } })
    if (r.status >= 300) throw new Error(`Slack answered ${r.status}`)
  }

  /** An error as it may be stored or shown: never with the webhook address in it. */
  private why(e: unknown, slackUrl: string | undefined): string {
    let s = String((e as Error)?.message ?? e)
    if (slackUrl) s = s.split(slackUrl).join('the webhook')
    return s.replace(/https:\/\/hooks\.slack(-gov)?\.com\/\S*/g, 'the webhook').replace(/\/hr\/\S+/g, '/hr/...').slice(0, 300)
  }

  /**
   * One pass for one workspace: every waiting review of a real run that somebody has not been told about. A test run is not
   * one: a run on draft or staging, or anything started by the console's Run a test (its request id starts with `console-test-`).
   */
  async send(tenantId: string): Promise<{ sent: number; failed: number }> {
    const r = await this.row(tenantId)
    const out = { sent: 0, failed: 0 }
    if (!r.enabled) return out
    const db = this.root.forTenant(tenantId)
    const { list, slack, buttons } = await this.targets(tenantId, r)
    if (!list.length) return out
    // only reviews somebody still has to be told about: a pass every 15 s must not go over every waiting one again
    const waiting = await db.query<{ id: string; workflow: string | null; node_id: string; question: string | null; data: unknown; private_data: string | null; options: string[] | null; need: number; due_at: Date | null; escalate_to: string | null; round: string }>(
      `select v.id, v.workflow, v.node_id, v.question, v.data, v.private_data, v.options, v.need, v.due_at, v.escalate_to, ${ROUND} as round from reviews v
         join runs u on u.id = v.run_id
         join review_notice_settings s on s.tenant_id = v.tenant_id
        where s.tenant_id = $1 and v.status = 'asked' and u.mode = 'live' and v.asked_at >= s.enabled_at
          and coalesce(u.meta->>'label', 'live') <> 'draft' and coalesce(u.dedupe_key, '') not like 'api:console-test-%'
          and exists (
            select 1 from unnest($2::text[], $3::text[]) t(channel, recipient)
              left join review_notices n on n.tenant_id = v.tenant_id and n.review_id = v.id and n.channel = t.channel || ${ROUND} and n.recipient = t.recipient
            where n.review_id is null or (n.attempts < $4 and ((n.status = 'failed' and n.updated_at <= $5) or (n.status = 'sending' and n.updated_at <= $6))))
        order by v.asked_at limit 200`,
      [tenantId, list.map((t) => t.channel), list.map((t) => t.to), MAX_TRIES, new Date(this.now().getTime() - RETRY_AFTER_MS).toISOString(), new Date(this.now().getTime() - STUCK_AFTER_MS).toISOString()],
    )
    if (!waiting.length) return out
    const workspace = await this.workspaceName(tenantId)
    for (const v of waiting) {
      const again = v.round === '#reminder' ? 'Still waiting' : v.round === '#escalated' ? `Nobody answered in time. Now also with: ${v.escalate_to}` : ''
      for (const t of list) {
        const channel = t.channel + v.round
        const now = this.now()
        const claim = await db.query(
          `insert into review_notices as n (tenant_id, review_id, channel, recipient, status, attempts, updated_at)
           values ($1,$2,$3,$4,'sending',1,$5)
           on conflict (tenant_id, review_id, channel, recipient) do update set status = 'sending', attempts = n.attempts + 1, updated_at = excluded.updated_at
             where n.attempts < $6 and ((n.status = 'failed' and n.updated_at <= $7) or (n.status = 'sending' and n.updated_at <= $8))
           returning attempts`,
          [tenantId, v.id, channel, t.to, now.toISOString(), MAX_TRIES, new Date(now.getTime() - RETRY_AFTER_MS).toISOString(), new Date(now.getTime() - STUCK_AFTER_MS).toISOString()],
        )
        if (!claim.length) continue
        let error: string | null = null
        try {
          const extra: string[] = []
          if (t.channel === 'email' && r.answer_links && this.deps.links && !this.deps.links.unavailable()) {
            const expires = new Date(now.getTime() + r.link_hours * 3600_000)
            const url = await this.deps.links.url(tenantId, v.id, t.to, expires)
            if (url) extra.push('', `Or answer without signing in. This link is only for you, do not forward it. It works once, until ${expires.toISOString().slice(0, 16).replace('T', ' ')} UTC:`, url)
          }
          if (t.channel === 'slack-buttons') {
            await this.deps.slack!.post(buttons!.token, t.to, {
              tenantId,
              reviewId: v.id,
              title: `${again ? `${again}. ` : ''}${v.question ?? 'Review'} (${workspace}, ${v.workflow ?? 'a workflow'}, step ${v.node_id})`,
              // what the reviewer has to look at, as on the console: the stored copy shows markers
              data: workingValue([tenantId, v.id, 'data'], v.data, v.private_data, this.deps.executionKey),
              options: v.options ?? [],
              need: v.need,
            })
          } else await this.deliver(t.channel, t.to, slack, {
            subject: `${v.round === '#reminder' ? 'Still waiting' : 'Waiting'} for your review: ${v.workflow ?? 'a workflow'}`,
            lines: [
              v.need > 1 ? `A run is waiting for ${v.need} people to approve it.` : 'A run is waiting for a person to review it.',
              ...(again ? [`${again}.`] : []),
              ...(v.due_at ? [`Answer before ${new Date(v.due_at).toISOString().slice(0, 16).replace('T', ' ')} UTC.`] : []),
              '',
              `Workspace: ${workspace}`,
              `Workflow: ${v.workflow ?? 'unknown'}`,
              `Step: ${v.node_id}`,
              '',
              `Open the review (you will be asked to sign in): ${this.link(tenantId, v.id)}`,
              ...extra,
            ],
          })
        } catch (e) {
          error = this.why(e, slack)
        }
        await db.query(`update review_notices set status = $5, error = $6 where tenant_id = $1 and review_id = $2 and channel = $3 and recipient = $4`, [tenantId, v.id, channel, t.to, error === null ? 'sent' : 'failed', error])
        if (error === null) out.sent++
        else out.failed++
      }
    }
    return out
  }

  /** A test message to everyone on the list, whether notices are on or not. Says what happened to each one. */
  async test(tenantId: string): Promise<TestResult[]> {
    const r = await this.row(tenantId)
    const slack = await this.slackUrl(tenantId)
    if (!r.emails.length && !r.slack_ref && !r.slack_buttons) throw new BadRequestError('there is nobody to tell: save an email address or a Slack webhook first')
    const workspace = await this.workspaceName(tenantId)
    const message = {
      subject: `Test: review notices for ${workspace}`,
      lines: ['This is a test from Code Hands AI. No run is waiting.', '', `Workspace: ${workspace}`, `Reviews open here: ${this.base()}/#/review?workspace=${encodeURIComponent(tenantId)}`],
    }
    const one = async (channel: 'email' | 'slack', to: string, shown: string): Promise<TestResult> => {
      try {
        if (channel === 'email' && !this.deps.mailer.configured) throw new Error('no mail server is set up (set SMTP_URL and restart)')
        if (channel === 'slack' && !slack) throw new Error('the webhook address is missing from the secret store')
        await this.deliver(channel, to, slack, message)
        return { channel, to: shown, ok: true }
      } catch (e) {
        return { channel, to: shown, ok: false, error: this.why(e, slack) }
      }
    }
    const results: TestResult[] = []
    for (const to of r.emails) results.push(await one('email', to, to))
    if (r.slack_ref) results.push(await one('slack', 'slack', 'the Slack webhook'))
    if (r.slack_buttons) {
      const to = r.slack_buttons.channel
      try {
        const buttons = await this.slackSecrets(tenantId)
        if (!buttons || !this.deps.slack) throw new Error('the bot token or the signing secret is missing on this server')
        await this.deps.slack.post(buttons.token, to, { tenantId, title: `This is a test from Code Hands AI for ${workspace}. No run is waiting.` })
        results.push({ channel: 'slack-buttons', to, ok: true })
      } catch (e) {
        results.push({ channel: 'slack-buttons', to, ok: false, error: this.why(e, undefined) })
      }
    }
    return results
  }

  /** The latest sends that did not arrive, for the screen. */
  async failures(tenantId: string, limit = 10) {
    const rows = await this.root.forTenant(tenantId).query(`select review_id, channel, recipient, attempts, error, updated_at from review_notices where tenant_id = $1 and status = 'failed' order by updated_at desc limit $2`, [tenantId, limit])
    return rows.map((x) => ({ reviewId: x.review_id as string, channel: (x.channel as string).split('#')[0]!, recipient: x.recipient as string, attempts: x.attempts as number, error: x.error as string, at: new Date(x.updated_at).toISOString() }))
  }

  /** What the link in a message starts with, and whether it only opens on the machine the server runs on. */
  linkBase(): { linkBase: string; linkLocalOnly: boolean } {
    let local = false
    try {
      local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(this.base()).hostname)
    } catch {
      local = true
    }
    return { linkBase: this.base(), linkLocalOnly: local }
  }
}
