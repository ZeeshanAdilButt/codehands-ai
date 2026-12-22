import { stableHash } from '@ap/core'
import { BadRequestError, NotFoundError } from '@ap/core'
import { scopedDocuments, type Broker, type Documents, type DatabaseRoot, type Mailbox, type Queue, type RunCreator } from '@ap/ports'
import { RUN_QUEUE, type RunJob } from './runs.ts'

/** A file name from outside, reduced to something safe to use inside a storage key. */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? ''
  const clean = base.replace(/[^A-Za-z0-9._ -]/g, '_').replace(/^\.+/, '_').slice(0, 120).trim()
  return clean || 'attachment'
}

/** The messages that started (or were deduped to) a run; `failed` lists the ones that could not be taken in. */
export type PolledMessages = { messageId: string; runId: string; deduped: boolean }[] & { failed: { messageId: string; error: string }[] }

/** What started a run. A new trigger picks its own name; nothing here has to change. */
export type IngressKind = 'webhook' | 'api' | 'email' | 'rabbitmq' | (string & {})

/**
 * Turns an email, webhook, API call or queue message into a run request: a tenant, a workflow, a dedupe
 * key and a payload. Large things (attachments) go to object storage first; the payload holds a reference.
 * The same key never starts two runs, so email polling and queue redelivery are harmless.
 */
export class IngressService {
  constructor(private root: DatabaseRoot, private runs: RunCreator, private queue: Queue, private docs: Documents) {}

  async defineSource(tenantId: string, s: { name: string; kind: IngressKind; workflow: string; settings?: Record<string, unknown> }) {
    await this.root.forTenant(tenantId).query(
      `insert into ingress_sources (tenant_id, name, kind, workflow, settings) values ($1,$2,$3,$4,$5::jsonb)
       on conflict (tenant_id, name) do update set kind = excluded.kind, workflow = excluded.workflow, settings = excluded.settings`,
      [tenantId, s.name, s.kind, s.workflow, JSON.stringify(s.settings ?? {})],
    )
  }

  async sources(tenantId: string) {
    return this.root.forTenant(tenantId).query('select name, kind, workflow, settings, enabled from ingress_sources order by name')
  }

  private async source(tenantId: string, name: string) {
    const r = (await this.root.forTenant(tenantId).query('select * from ingress_sources where name = $1 and enabled', [name]))[0]
    if (!r) throw new NotFoundError(`no ingress source "${name}"`)
    return r as { name: string; kind: IngressKind; workflow: string; settings: Record<string, any> }
  }

  /** The common path: create the run (deduped) and queue it. */
  async accept(a: { tenantId: string; workflow: string; kind: IngressKind; payload: unknown; dedupeKey: string; customer?: string; label?: string }) {
    const { runId, deduped } = await this.runs.createRun({ tenantId: a.tenantId, workflow: a.workflow, input: a.payload, triggerKind: a.kind, dedupeKey: a.dedupeKey, customer: a.customer, label: a.label })
    if (!deduped) await this.queue.enqueue({ tenantId: a.tenantId, queue: RUN_QUEUE, payload: { type: 'start', runId } satisfies RunJob, dedupeKey: `start:${runId}` })
    return { runId, deduped }
  }

  /** Webhook: dedupe by the caller's request id header, else by a hash of the body. */
  async webhook(tenantId: string, sourceName: string, body: unknown, headers: Record<string, string> = {}) {
    const s = await this.source(tenantId, sourceName)
    const h = (k: string) => headers[k] ?? headers[k.toLowerCase()]
    const key = h('idempotency-key') ?? h('x-request-id') ?? `body:${stableHash(body)}`
    return this.accept({ tenantId, workflow: s.workflow, kind: 'webhook', payload: body, dedupeKey: `webhook:${sourceName}:${key}`, customer: h('x-customer') })
  }

  /** API: the caller's request id is the dedupe key; no id means every call is a new run. */
  async api(tenantId: string, workflow: string, body: unknown, o: { requestId?: string; customer?: string; label?: string; kind?: IngressKind } = {}) {
    return this.accept({ tenantId, workflow, kind: o.kind ?? 'api', payload: body, dedupeKey: o.requestId ? `api:${o.requestId}` : `api:auto:${Math.random().toString(36).slice(2)}${Date.now()}`, customer: o.customer, label: o.label })
  }

  /**
   * Email: pull new messages, store attachments, start one run per Message-ID. One bad message does not stop
   * the others; it is listed in `failed` so the caller can log or retry it.
   */
  async pollMailbox(tenantId: string, sourceName: string, mailbox: Mailbox) {
    const s = await this.source(tenantId, sourceName)
    const docs = scopedDocuments(this.docs, tenantId)
    const out: PolledMessages = Object.assign([] as { messageId: string; runId: string; deduped: boolean }[], { failed: [] as { messageId: string; error: string }[] })
    for (const m of await mailbox.fetchNew()) {
      try {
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
        const r = await this.accept({
          tenantId, workflow: s.workflow, kind: 'email', dedupeKey: `email:${sourceName}:${m.messageId}`,
          payload: { messageId: m.messageId, from: m.from, to: m.to, subject: m.subject, body: m.body, attachments },
        })
        if (attachments.length) await this.root.forTenant(tenantId).query('update documents set run_id = $2 where key = any($1::text[]) and run_id is null', [attachments.map((x) => x.ref), r.runId])
        out.push({ messageId: m.messageId, ...r })
      } catch (e) {
        out.failed.push({ messageId: m.messageId, error: String((e as Error).message ?? e) })
      }
    }
    return out
  }

  /** RabbitMQ (or any broker): one run per message id. Returns the unsubscribe function. */
  async consume(tenantId: string, sourceName: string, broker: Broker, queueName: string) {
    const s = await this.source(tenantId, sourceName)
    return broker.subscribe(queueName, async (msg) => {
      await this.accept({ tenantId, workflow: s.workflow, kind: 'rabbitmq', payload: msg.body, dedupeKey: `rabbit:${queueName}:${msg.id}` })
    })
  }
}
