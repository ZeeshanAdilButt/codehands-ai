import { hashToken, newToken } from './accounts/tokens.ts'
import { AuthError } from './accounts/errors.ts'
import { stableHash } from '@ap/core'
import { BadRequestError, NotFoundError } from '@ap/core'
import { messagePayload, scopedDocuments, type Broker, type Documents, type DatabaseRoot, type Mailbox, type Queue, type RawEmail, type RunCreator } from '@ap/ports'
import { CustomerService } from './customers.ts'
import { startsOwnRun, takeReply, type ReplyFacts } from './replies.ts'
import { startJob, wakeUp } from './runs.ts'

/** A file name from outside, reduced to something safe to use inside a storage key. */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? ''
  const clean = base.replace(/[^A-Za-z0-9._ -]/g, '_').replace(/^\.+/, '_').slice(0, 120).trim()
  return clean || 'attachment'
}

interface FailedMessage { messageId: string; error: string }
/** Told once about messages that keep failing. */
type OnStuck = (tenantId: string, sourceName: string, stuck: FailedMessage[]) => Promise<void>

/**
 * The messages that started (or were deduped to) a run; `failed` lists the ones that could not be taken in, `stuck` those
 * of them that have now failed often enough to tell somebody.
 */
export type PolledMessages = { messageId: string; runId: string; deduped: boolean }[] & { failed: FailedMessage[]; stuck: FailedMessage[] }

/** What started a run. A new trigger picks its own name; nothing here has to change. */
export type IngressKind = 'webhook' | 'api' | 'email' | 'rabbitmq' | (string & {})

/** What starts a run, without what came in. */
interface Intake { workflow: string; kind: IngressKind; dedupeKey: string; headers?: Record<string, string>; customer?: string; label?: string; test?: boolean; tried?: TriedRun }
/** A test run that starts on a version of its own choice, made from another run, with changes to try (`TriedChanges` of the engine). */
export interface TriedRun { bundleId: string; parentRunId?: string; changes: Record<string, unknown> }
/** A crash between the row of a late reply and its own run is repaired after this long. */
const LEFT_BEHIND_MS = 60_000

/**
 * Turns an email, webhook, API call or queue message into a run request: a tenant, a workflow, a dedupe
 * key and a payload. Large things (attachments) go to object storage first; the payload holds a reference.
 * The same key never starts two runs, so email polling and queue redelivery are harmless.
 */
export class IngressService {
  constructor(private root: DatabaseRoot, private runs: RunCreator, private queue: Queue, private docs: Documents, private customers = new CustomerService(root), private executionKey?: Buffer) {}

  async defineSource(tenantId: string, s: { name: string; kind: IngressKind; workflow: string; settings?: Record<string, unknown> }) {
    await this.root.forTenant(tenantId).query(
      `insert into ingress_sources (tenant_id, name, kind, workflow, settings) values ($1,$2,$3,$4,$5::jsonb)
       on conflict (tenant_id, name) do update set kind = excluded.kind, workflow = excluded.workflow, settings = excluded.settings`,
      [tenantId, s.name, s.kind, s.workflow, JSON.stringify(s.settings ?? {})],
    )
  }

  /** A new token that may start this source and nothing else. It replaces the earlier one and is shown only now. */
  async newSourceToken(tenantId: string, name: string): Promise<string> {
    const token = newToken('jfw_')
    await this.setSourceToken(tenantId, name, hashToken(token))
    return token
  }

  async setSourceToken(tenantId: string, name: string, hash: string | null): Promise<void> {
    const r = await this.root.forTenant(tenantId).query('update ingress_sources set token_hash = $2 where name = $1 returning name', [name, hash])
    if (!r.length) throw new NotFoundError(`no ingress source "${name}"`)
  }

  /** Paused, a source starts nothing: webhooks, Slack events and mailbox polling all pass over it. */
  async setEnabled(tenantId: string, name: string, enabled: boolean, actor: string): Promise<void> {
    const db = this.root.forTenant(tenantId)
    if (!(await db.query('update ingress_sources set enabled = $2 where name = $1 returning name', [name, enabled])).length) throw new NotFoundError(`no ingress source "${name}"`)
    await db.query('insert into audit_log (tenant_id, actor, action, target) values ($1,$2,$3,$4)', [tenantId, actor, enabled ? 'source.resumed' : 'source.paused', name])
  }

  async sourceTokenMatches(tenantId: string, name: string, token: string): Promise<boolean> {
    return (await this.root.forTenant(tenantId).query('select 1 from ingress_sources where name = $1 and token_hash = $2 and enabled', [name, hashToken(token)])).length > 0
  }

  async sources(tenantId: string) {
    return this.root.forTenant(tenantId).query('select name, kind, workflow, settings, enabled from ingress_sources order by name')
  }

  /** Where everything from outside comes in (webhook, Slack, mail, queue): a suspended workspace starts nothing. */
  private async source(tenantId: string, name: string) {
    if ((await this.root.query(`select 1 from tenants where id = $1 and status = 'suspended'`, [tenantId])).length) throw new AuthError(403, 'this workspace is suspended', 'suspended')
    const r = (await this.root.forTenant(tenantId).query('select * from ingress_sources where name = $1 and enabled', [name]))[0]
    if (!r) throw new NotFoundError(`no ingress source "${name}"`)
    return r as { name: string; kind: IngressKind; workflow: string; settings: Record<string, any> }
  }

  /**
   * The common path: create the run (deduped) and queue it. With `mail` it first looks whether the email answers one
   * that a run waits for: then that run goes on, and `runId` is that run. A reply that came too late or from somebody
   * else starts a run like any email, and the two are linked.
   *
   * What starts a run goes in this order:
   * 1. a message that already started a run gives that run, told by the workflow that was asked for;
   * 2. whose message it is (`headers` and the payload), unless the caller says so;
   * 3. that customer's own workflow, if it is live, else the one asked for. A test or a draft always runs what was asked for.
   * So a second delivery never starts a second run, also when the customer or their workflow changed in between.
   */
  async accept(a: Intake & { tenantId: string; payload: unknown; mail?: ReplyFacts }): Promise<{ runId: string; deduped: boolean }> {
    const { tenantId, payload, mail, ...intake } = a
    const reply = mail && (await takeReply(this.root, tenantId, mail, payload, intake, this.executionKey))
    if (!reply) return this.start(tenantId, intake, payload)
    if (startsOwnRun(reply.outcome)) return this.startLinked(tenantId, reply.key, intake, payload)
    // also for a repeat: the first delivery may have died before this. The key keeps it at one message
    if (reply.outcome === 'woke' && reply.waitId) await this.queue.enqueue(wakeUp(tenantId, reply.runId, reply.waitId))
    return { runId: reply.runId, deduped: true }
  }

  /** A reply that is no answer to the run it belongs to: a run of its own, and the link between the two. */
  private async startLinked(tenantId: string, key: string, intake: Intake, payload: unknown) {
    const r = await this.start(tenantId, intake, payload)
    await this.root.forTenant(tenantId).query('update run_messages set started_run_id = $3, intake = null where tenant_id = $1 and message_key = $2 and started_run_id is null', [tenantId, key, r.runId])
    return r
  }

  /**
   * Replies that still need a run of their own: one that came before its run waited, when that run ended without ever
   * waiting for it, and one whose own run was not started because the program stopped.
   */
  async startUntaken(tenantId: string): Promise<{ started: number }> {
    const db = this.root.forTenant(tenantId)
    const rows = await db.query(
      `select m.message_key, m.payload, m.private_payload, m.intake from run_messages m left join runs r on r.id = m.run_id
        where m.tenant_id = $1 and m.intake is not null and m.created_at < now() - ($2 || ' milliseconds')::interval
          and (m.outcome <> 'early' or r.id is null or r.status in ('finished','failed','cancelled')) order by m.created_at limit 50`,
      [tenantId, String(LEFT_BEHIND_MS)],
    )
    let started = 0
    const errors: unknown[] = []
    for (const m of rows) try {
      const payload = messagePayload(tenantId, m, this.executionKey)
      await db.query(`update run_messages set outcome = 'late' where tenant_id = $1 and message_key = $2 and outcome = 'early'`, [tenantId, m.message_key])
      if (payload) {
        const { runId } = await this.startLinked(tenantId, m.message_key, m.intake, payload)
        await this.ownFiles(tenantId, payload.attachments ?? [], runId)
        started++
      } else await db.query('update run_messages set intake = null where tenant_id = $1 and message_key = $2', [tenantId, m.message_key])
    } catch (e) {
      // one whose workflow is gone must not hold up the others; it is tried again and shows in the log
      errors.push(e)
    }
    if (errors.length) throw errors[0]
    return { started }
  }

  /** The files of a message belong to the run that works with it: its page may open them, and they go when its data goes. */
  private async ownFiles(tenantId: string, files: { ref: string }[], runId: string) {
    if (files.length) await this.root.forTenant(tenantId).query('update documents set run_id = $2 where key = any($1::text[])', [files.map((x) => x.ref), runId])
  }

  private async start(tenantId: string, a: Intake, payload: unknown) {
    const before = await this.runs.findRun(tenantId, a.workflow, a.dedupeKey)
    const { runId, deduped } = before ? { runId: before, deduped: true } : await this.create(tenantId, a, payload)
    // also for a repeat: the first delivery may have died between the run row and the queue. The key keeps it at one
    // message, and a start for a run that is over does nothing.
    await this.queue.enqueue(startJob(tenantId, runId))
    return { runId, deduped }
  }

  /** The run row of a message that comes for the first time: whose it is, and which workflow is theirs. */
  private async create(tenantId: string, a: Intake, payload: unknown) {
    const live = (a.label ?? 'live') === 'live' && !a.test
    const who = await this.customers.resolve(tenantId, { workflow: a.workflow, payload, headers: a.headers, customer: a.customer, ownWorkflow: live })
    return this.runs.createRun({
      tenantId, workflow: who.workflow, askedWorkflow: a.workflow, input: payload, triggerKind: a.kind, dedupeKey: a.dedupeKey,
      customer: who.customer, recognised: who.recognised, label: a.label, test: a.test,
      ...(a.test && a.tried ? { bundleId: a.tried.bundleId, parentRunId: a.tried.parentRunId, meta: { try: a.tried.changes } } : {}),
    })
  }

  /** Webhook: dedupe by the caller's request id header, else by a hash of the body. */
  async webhook(tenantId: string, sourceName: string, body: unknown, headers: Record<string, string> = {}) {
    const s = await this.source(tenantId, sourceName)
    const h = (k: string) => headers[k] ?? headers[k.toLowerCase()]
    const key = h('idempotency-key') ?? h('x-request-id') ?? `body:${stableHash(body)}`
    return this.accept({ tenantId, workflow: s.workflow, kind: 'webhook', payload: body, dedupeKey: `webhook:${sourceName}:${key}`, headers, customer: h('x-customer') })
  }

  /** API: the caller's request id is the dedupe key; no id means every call is a new run. */
  async api(tenantId: string, workflow: string, body: unknown, o: { requestId?: string; customer?: string; label?: string; test?: boolean; kind?: IngressKind; tried?: TriedRun } = {}) {
    return this.accept({ tenantId, workflow, kind: o.kind ?? 'api', payload: body, dedupeKey: o.requestId ? `api:${o.requestId}` : `api:auto:${Math.random().toString(36).slice(2)}${Date.now()}`, customer: o.customer, label: o.label, test: o.test, tried: o.tried })
  }

  /**
   * Email: pull new messages, store attachments, start one run per Message-ID. One bad message does not stop
   * the others; it is listed in `failed` so the caller can log or retry it.
   */
  async pollMailbox(tenantId: string, sourceName: string, mailbox: Mailbox) {
    const s = await this.source(tenantId, sourceName)
    const out: PolledMessages = Object.assign([] as { messageId: string; runId: string; deduped: boolean }[], { failed: [], stuck: [] })
    for (const m of await mailbox.fetchNew()) {
      try {
        out.push({ messageId: m.messageId, ...(await this.takeMail(tenantId, m, { workflow: s.workflow, dedupeKey: `email:${sourceName}:${m.messageId}` })) })
      } catch (e) {
        out.failed.push({ messageId: m.messageId, error: String((e as Error).message ?? e) })
      }
    }
    // the mailbox moves on and keeps what did not get in, to offer it again
    const stuck = new Set((await mailbox.commit?.(out.failed.map((f) => f.messageId))) ?? [])
    out.stuck = out.failed.filter((f) => stuck.has(f.messageId))
    return out
  }

  /** One email: its files are stored, and it starts a run or goes to the run that waits for it. */
  async takeMail(tenantId: string, m: RawEmail, to: { workflow: string; dedupeKey: string; label?: string; test?: boolean }): Promise<{ runId: string; deduped: boolean }> {
    if (m.unreadable) throw new Error(m.unreadable)
    const docs = scopedDocuments(this.docs, tenantId)
    const attachments = []
    const used = new Set<string>()
    for (const [i, a] of (m.attachments ?? []).entries()) {
      let name = safeFileName(a.filename)
      if (used.has(name)) name = `${i}-${name}`
      used.add(name)
      const ref = `${tenantId}/mail/${stableHash(m.messageId)}/${name}`
      await docs.put(ref, a.data, { contentType: a.contentType })
      await this.root.forTenant(tenantId).query(
        `insert into documents (tenant_id, key, filename, content_type, size) values ($1,$2,$3,$4,$5) on conflict do nothing`,
        [tenantId, ref, a.filename, a.contentType, typeof a.data === 'string' ? a.data.length : a.data.byteLength],
      )
      attachments.push({ filename: name, contentType: a.contentType, ref })
    }
    const r = await this.accept({ tenantId, kind: 'email', ...to, payload: { messageId: m.messageId, from: m.from, to: m.to, subject: m.subject, body: m.body, attachments, ...(m.date ? { date: m.date } : {}) }, mail: m })
    if (attachments.length) await this.root.forTenant(tenantId).query('update documents set run_id = $2 where key = any($1::text[]) and run_id is null', [attachments.map((x) => x.ref), r.runId])
    return r
  }

  /** RabbitMQ (or any broker): one run per message id. Returns the unsubscribe function. */
  async consume(tenantId: string, sourceName: string, broker: Broker, queueName: string) {
    const s = await this.source(tenantId, sourceName)
    return broker.subscribe(queueName, async (msg) => {
      await this.accept({ tenantId, workflow: s.workflow, kind: 'rabbitmq', payload: msg.body, dedupeKey: `rabbit:${queueName}:${msg.id}` })
    })
  }

  /**
   * Slack Events API: normalizes an incoming event_callback payload, skips bot messages to prevent loops,
   * and starts one deduped run per `event_id`.
   */
  async slackEvent(tenantId: string, sourceName: string, body: any): Promise<{ ignored?: boolean; reason?: string; runId?: string; deduped?: boolean }> {
    const s = await this.source(tenantId, sourceName)
    const ev = body?.event
    if (body?.type !== 'event_callback' || !ev || typeof ev !== 'object') {
      return { ignored: true, reason: 'not_event_callback' }
    }
    if (ev.bot_id || ev.subtype === 'bot_message') {
      return { ignored: true, reason: 'bot_message' }
    }
    const eventId = String(body.event_id ?? `${ev.channel ?? 'ch'}:${ev.ts ?? ev.event_ts ?? Date.now()}`)
    const payload = {
      eventId,
      type: String(ev.type ?? 'message'),
      channel: String(ev.channel ?? ''),
      user: String(ev.user ?? ''),
      text: String(ev.text ?? ''),
      ...(ev.thread_ts ? { threadTs: String(ev.thread_ts) } : {}),
      ...(ev.ts ?? ev.event_ts ? { ts: String(ev.ts ?? ev.event_ts) } : {}),
      ...(body.team_id ? { teamId: String(body.team_id) } : {}),
    }
    const r = await this.accept({
      tenantId,
      workflow: s.workflow,
      kind: 'slack',
      payload,
      dedupeKey: `slack:${sourceName}:${eventId}`,
    })
    return r
  }

  /** Polls every enabled `kind = 'email'` ingress source across all tenants. */
  async pollEnabledEmails(
    buildMailbox: (tenantId: string, source: { name: string; settings: Record<string, any> }) => Promise<Mailbox | undefined>,
    onError?: (tenantId: string, sourceName: string, err: unknown) => void,
    onStuck?: OnStuck,
  ): Promise<{ polled: number; started: number; failed: number }> {
    const tenants = await this.root.query<{ id: string }>(`select id from tenants where status <> 'suspended' order by id`)
    let polled = 0
    let started = 0
    let failed = 0
    for (const { id: tenantId } of tenants) {
      // one workspace that cannot be read does not stop the mail of the others
      const sources = await this.root.forTenant(tenantId).query<{ name: string; settings: Record<string, any> }>(
        `select name, settings from ingress_sources where kind = 'email' and enabled`,
      ).catch((err) => {
        failed++
        onError?.(tenantId, '*', err)
        return []
      })
      for (const src of sources) {
        try {
          const mb = await buildMailbox(tenantId, src)
          if (!mb) continue
          polled++
          const res = await this.pollMailbox(tenantId, src.name, mb)
          started += res.filter((r) => !r.deduped).length
          failed += res.failed.length
          for (const f of res.failed) onError?.(tenantId, src.name, new Error(`message ${f.messageId} was not taken in and will be read again: ${f.error}`))
          if (res.stuck.length) await onStuck?.(tenantId, src.name, res.stuck)
        } catch (err) {
          failed++
          onError?.(tenantId, src.name, err)
        }
      }
    }
    return { polled, started, failed }
  }

  /** Runs `pollEnabledEmails` on a non-overlapping interval until `stop()` is called. */
  loop(
    buildMailbox: (tenantId: string, source: { name: string; settings: Record<string, any> }) => Promise<Mailbox | undefined>,
    intervalMs = 60_000,
    onError?: (tenantId: string, sourceName: string, err: unknown) => void,
    onStuck?: OnStuck,
    onPass?: () => unknown,
  ): { stop(): void } {
    let busy = false
    let stopped = false
    const tick = async () => {
      if (busy || stopped) return
      busy = true
      try {
        await this.pollEnabledEmails(buildMailbox, onError, onStuck)
        await onPass?.()
      } catch (e) {
        onError?.('*', '*', e)
      } finally {
        busy = false
      }
    }
    const t = setInterval(() => void tick(), intervalMs)
    return {
      stop: () => {
        stopped = true
        clearInterval(t)
      },
    }
  }
}
