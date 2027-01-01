import { BadRequestError } from '@ap/core'
import type { Database, DatabaseRoot, Documents } from '@ap/ports'

export interface RetentionSettings {
  /** Whether old data is removed on a schedule. */
  enabled: boolean
  /** Days after a run ends that its data is kept. */
  fullDays: number
  /** The same for runs that became test cases or were looked at by a person. Never less than `fullDays`. */
  keptDays: number
  updatedBy: string | null
  updatedAt: string | null
  lastRunAt: string | null
}

/** One purge that removed something, as the audit log has it. */
export interface PurgeRecord {
  at: string
  actor: string
  trigger: 'schedule' | 'manual'
  runs: number
  files: number
  fullDays: number
  keptDays: number
}

export const RETENTION_DEFAULTS = { fullDays: 30, keptDays: 90 }
const MAX_DAYS = 3650
/** Run ids named in one audit entry. The counts are always of everything. */
const NAMED = 200
/** Runs purged in one transaction, and how many transactions one pass may take. The rest is for the next pass. */
const BATCH = 200
const BATCHES = 50

const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null)

/**
 * Retention for run payloads and recordings (questions 24 and 25). Defaults: 30 days of full payloads,
 * 90 days for runs that became test cases or were looked at by a person. After that the inputs, outputs and
 * recorded calls are removed and only the summary stays (status, cost, tokens, timings, event types).
 * Every copy goes: run rows, node rows, event payloads, saved run state (checkpoints), edited-data feedback,
 * review answers waiting in the queue, and the stored attachments. A purged run can no longer be replayed.
 * It works in batches, so a first pass over a year is not one huge transaction. It is safe to run twice. The timers run it for every workspace whose owner turned it on.
 */
export class RetentionService {
  constructor(private root: DatabaseRoot, private docs?: Documents) {}

  async settings(tenantId: string): Promise<RetentionSettings> {
    const r = (await this.root.forTenant(tenantId).query('select enabled, full_days, kept_days, updated_by, updated_at, last_run_at from retention_settings where tenant_id = $1', [tenantId]))[0]
    if (!r) return { enabled: false, ...RETENTION_DEFAULTS, updatedBy: null, updatedAt: null, lastRunAt: null }
    return { enabled: r.enabled === true, fullDays: Number(r.full_days), keptDays: Number(r.kept_days), updatedBy: r.updated_by ?? null, updatedAt: iso(r.updated_at), lastRunAt: iso(r.last_run_at) }
  }

  async save(tenantId: string, s: { enabled: boolean; fullDays: number; keptDays: number }, actor: string): Promise<RetentionSettings> {
    for (const days of [s.fullDays, s.keptDays]) if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new BadRequestError(`give a whole number of days from 1 to ${MAX_DAYS}`)
    if (s.keptDays < s.fullDays) throw new BadRequestError('runs that were reviewed or became test cases cannot be kept for fewer days than other runs')
    await this.root.forTenant(tenantId).transaction(async (tx) => {
      await tx.query(
        `insert into retention_settings (tenant_id, enabled, full_days, kept_days, updated_by) values ($1,$2,$3,$4,$5)
         on conflict (tenant_id) do update set enabled = $2, full_days = $3, kept_days = $4, updated_by = $5, updated_at = now()`,
        [tenantId, s.enabled, s.fullDays, s.keptDays, actor],
      )
      await tx.query(`insert into audit_log (tenant_id, actor, action, detail) values ($1,$2,'retention.settings',$3::jsonb)`, [tenantId, actor, JSON.stringify({ enabled: s.enabled, fullDays: s.fullDays, keptDays: s.keptDays })])
    })
    return this.settings(tenantId)
  }

  /** The latest purges that removed something, newest first. */
  async purges(tenantId: string, limit = 10): Promise<PurgeRecord[]> {
    const rows = await this.root.forTenant(tenantId).query(`select actor, detail, at from audit_log where tenant_id = $1 and action = 'retention.purge' order by id desc limit $2`, [tenantId, limit])
    return rows.map((r) => ({ at: iso(r.at)!, actor: r.actor as string, trigger: r.detail.trigger ?? 'manual', runs: r.detail.runs, files: r.detail.files ?? 0, fullDays: r.detail.fullDays, keptDays: r.detail.keptDays }))
  }

  /** What the timers call: purges a workspace that asked for it, with its own days. */
  async runDue(tenantId: string): Promise<{ runs: number }> {
    if (!(await this.settings(tenantId)).enabled) return { runs: 0 }
    const r = await this.purge(tenantId, { trigger: 'schedule' })
    await this.root.forTenant(tenantId).query('update retention_settings set last_run_at = now() where tenant_id = $1', [tenantId])
    return r
  }

  /** Removes what is past its age now. Without days it uses the workspace's own, or the defaults. */
  async purge(tenantId: string, o: { fullDays?: number; keptDays?: number; actor?: string; trigger?: PurgeRecord['trigger'] } = {}): Promise<{ runs: number }> {
    const db = this.root.forTenant(tenantId)
    const saved = await this.settings(tenantId)
    const fullDays = o.fullDays ?? saved.fullDays
    const keptDays = o.keptDays ?? Math.max(saved.keptDays, fullDays)
    const settings = { fullDays, keptDays, trigger: o.trigger ?? ('manual' as const) }
    let total = 0
    // a batch that cannot be removed is passed over, so it does not stand in front of every later run
    const stuck: string[] = []
    let trouble: unknown
    for (let batch = 0; batch < BATCHES; batch++) {
      let ids: string[] = []
      try {
        await db.transaction(async (tx) => {
          const rows = await tx.query(
            `select r.id from runs r
             where r.status in ('finished','failed','cancelled') and coalesce(r.meta->>'purged', 'false') <> 'true'
               and r.finished_at < now() - (case when exists (select 1 from test_cases c where c.source_run_id = r.id)
                                                  or exists (select 1 from reviews v where v.run_id = r.id)
                                             then $2 else $1 end || ' days')::interval
               and r.id <> all($3::text[])
             order by r.finished_at limit ${BATCH}`,
            [String(fullDays), String(keptDays), stuck],
          )
          ids = rows.map((r) => r.id as string)
          if (ids.length) await this.remove(tx, tenantId, ids, o.actor ?? 'system', settings)
        })
        total += ids.length
      } catch (e) {
        if (!ids.length) throw e
        trouble ??= e
        stuck.push(...ids)
      }
      if (ids.length < BATCH) break
    }
    if (trouble) throw trouble
    return { runs: total }
  }

  private async remove(tx: Database, tenantId: string, ids: string[], actor: string, settings: Pick<PurgeRecord, 'fullDays' | 'keptDays' | 'trigger'>): Promise<void> {
    await tx.query(`update runs set input = null, output = null, private_input = null, private_output = null, customer_pin = null, private_customer = null, meta = meta || '{"purged": true}'::jsonb where id = any($1::text[])`, [ids])
    await tx.query('update node_runs set input = null, output = null, private_input = null, private_output = null where run_id = any($1::text[])', [ids])
    await tx.query(`update events set private_data = null, data = jsonb_build_object('purged', true) where run_id = any($1::text[]) and (type like 'call.%' or type like 'node.%' or type like 'review.%' or type like 'wait.%' or type like 'runner.%')`, [ids])
    await tx.query(`update reviews set data = null, private_data = null, answer = null, pending_answer = null, answer_check = null, approved_print = null where run_id = any($1::text[])`, [ids])
    await tx.query('update review_votes set comment = null, private_comment = null where review_id in (select id from reviews where run_id = any($1::text[]))', [ids])
    await tx.query('update run_messages set payload = null, private_payload = null, intake = null where run_id = any($1::text[])', [ids])
    await tx.query('update run_waits set result = null, private_result = null where run_id = any($1::text[])', [ids])
    await tx.query(`update feedback set before = null, after = null where run_id = any($1::text[])`, [ids])
    await tx.query('update test_cases set private_expected = null where source_run_id = any($1::text[])', [ids])
    // the answers of a judge quote the text of the run; its verdict and reason stay
    await tx.query('update judge_verdicts set answers = null where run_id = any($1::text[]) and answers is not null', [ids])
    await tx.query('delete from checkpoint_writes where thread_id = any($1::text[])', [ids])
    await tx.query('delete from checkpoints where thread_id = any($1::text[])', [ids])
    await tx.query(`update queue_messages set payload = case when payload->>'type' = 'sealedResume' then payload - 'state' else payload - 'answer' end where status in ('done','failed') and payload->>'runId' = any($1::text[])`, [ids])
    const files = await tx.query('select key from documents where run_id = any($1::text[])', [ids])
    // files first: if one cannot be removed the purge fails and the rows stay, so the next run tries again
    for (const f of files) await this.docs?.delete(f.key as string)
    // what was read out of the files: the text of every page and the values found in it
    const reads = 'select id from document_reads where key in (select key from documents where run_id = any($1::text[]))'
    await tx.query(`delete from document_fields where run_id = any($1::text[]) or document_id in (${reads})`, [ids])
    await tx.query(`delete from document_pages where document_id in (${reads})`, [ids])
    await tx.query('delete from document_reads where key in (select key from documents where run_id = any($1::text[]))', [ids])
    await tx.query('delete from documents where run_id = any($1::text[])', [ids])
    const removed = { runs: ids.length, files: files.length, ...settings, runIds: ids.slice(0, NAMED) }
    await tx.query(`insert into audit_log (tenant_id, actor, action, detail) values ($1,$2,'retention.purge',$3::jsonb)`, [tenantId, actor, JSON.stringify(removed)])
  }
}
