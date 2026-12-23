import type { DatabaseRoot, Documents } from '@ap/ports'

/**
 * Retention for run payloads and recordings (questions 24 and 25). Defaults: 30 days of full payloads,
 * 90 days for runs that became test cases or were looked at by a person. After that the inputs, outputs and
 * recorded calls are removed and only the summary stays (status, cost, tokens, timings, event types).
 * Every copy goes: run rows, node rows, event payloads, saved run state (checkpoints), edited-data feedback,
 * review answers waiting in the queue, and the stored attachments. A purged run can no longer be replayed. Run it on a schedule; it is safe to run twice.
 */
export class RetentionService {
  constructor(private root: DatabaseRoot, private docs?: Documents) {}

  async purge(tenantId: string, o: { fullDays?: number; keptDays?: number } = {}): Promise<{ runs: number }> {
    const db = this.root.forTenant(tenantId)
    const full = String(o.fullDays ?? 30)
    const kept = String(o.keptDays ?? 90)
    return db.transaction(async (tx) => {
      const rows = await tx.query(
        `select r.id from runs r
         where r.status in ('finished','failed','cancelled') and coalesce(r.meta->>'purged', 'false') <> 'true'
           and r.finished_at < now() - (case when exists (select 1 from test_cases c where c.source_run_id = r.id)
                                              or exists (select 1 from reviews v where v.run_id = r.id)
                                         then $2 else $1 end || ' days')::interval`,
        [full, kept],
      )
      const ids = rows.map((r) => r.id as string)
      if (!ids.length) return { runs: 0 }
      await tx.query(`update runs set input = null, output = null, private_input = null, private_output = null, meta = meta || '{"purged": true}'::jsonb where id = any($1::text[])`, [ids])
      await tx.query('update node_runs set input = null, output = null where run_id = any($1::text[])', [ids])
      await tx.query(`update events set private_data = null, data = jsonb_build_object('purged', true) where run_id = any($1::text[]) and (type like 'call.%' or type like 'node.%' or type like 'review.%')`, [ids])
      await tx.query(`update reviews set data = null, answer = null, pending_answer = null where run_id = any($1::text[])`, [ids])
      await tx.query(`update feedback set before = null, after = null where run_id = any($1::text[])`, [ids])
      await tx.query('update test_cases set private_expected = null where source_run_id = any($1::text[])', [ids])
      await tx.query('delete from checkpoint_writes where thread_id = any($1::text[])', [ids])
      await tx.query('delete from checkpoints where thread_id = any($1::text[])', [ids])
      await tx.query(`update queue_messages set payload = case when payload->>'type' = 'sealedResume' then payload - 'state' else payload - 'answer' end where status in ('done','failed') and payload->>'runId' = any($1::text[])`, [ids])
      const files = await tx.query('select key from documents where run_id = any($1::text[])', [ids])
      // files first: if one cannot be removed the purge fails and the rows stay, so the next run tries again
      for (const f of files) await this.docs?.delete(f.key as string)
      await tx.query('delete from documents where run_id = any($1::text[])', [ids])
      await tx.query(`insert into audit_log (tenant_id, actor, action, detail) values ($1,'system','retention.purge',$2::jsonb)`, [tenantId, JSON.stringify({ runs: ids.length })])
      return { runs: ids.length }
    })
  }
}
