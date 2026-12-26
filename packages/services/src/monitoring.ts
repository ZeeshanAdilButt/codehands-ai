import type { PlatformEvent } from '@ap/core'
import type { Database, DatabaseRoot } from '@ap/ports'

export interface BoxRollup {
  nodeId: string
  hour: string
  runs: number
  ok: number
  failed: number
  retries: number
  avgMs: number
  costUsd: number
  tokens: number
}

/**
 * Rollups by box and hour, built from the event stream. `listener(db)` is attached to the recorder, so
 * every event updates the numbers as it is written. Replay runs are left out so they never skew the
 * success rate of live traffic.
 */
export class MonitoringService {
  private runInfo = new Map<string, { workflow: string; bundleId: string; mode: string }>()
  constructor(private root: DatabaseRoot) {}

  listener(db: Database) {
    return async (e: PlatformEvent) => {
      if (!e.nodeId) return
      const delta: Record<string, number> = { runs: 0, ok: 0, failed: 0, retries: 0, ms: 0, cost: 0, tokens: 0 }
      switch (e.type) {
        case 'node.finished': delta.runs = 1; delta.ok = 1; delta.ms = Number(e.data.ms ?? 0); break
        case 'node.failed': delta.runs = 1; delta.failed = 1; break
        case 'node.retried': delta.retries = 1; break
        case 'call.model': delta.cost = Number(e.data.costUsd ?? 0); delta.tokens = Number(e.data.tokensIn ?? 0) + Number(e.data.tokensOut ?? 0); break
        default: return
      }
      let info = this.runInfo.get(e.runId)
      if (!info) {
        const r = (await db.query('select workflow, bundle_id, mode from runs where id = $1', [e.runId]))[0]
        if (!r) return
        info = { workflow: r.workflow, bundleId: r.bundle_id ?? '', mode: r.mode }
        if (this.runInfo.size >= 5000) this.runInfo.delete(this.runInfo.keys().next().value!)
        this.runInfo.set(e.runId, info)
      }
      if (info.mode !== 'live') return
      const hour = new Date(e.ts)
      hour.setUTCMinutes(0, 0, 0)
      await db.query(
        `insert into rollups_hourly (tenant_id, workflow, bundle_id, node_id, hour, runs, ok, failed, retries, ms_total, cost_usd, tokens)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         on conflict (tenant_id, workflow, bundle_id, node_id, hour) do update set runs = rollups_hourly.runs + excluded.runs,
           ok = rollups_hourly.ok + excluded.ok, failed = rollups_hourly.failed + excluded.failed, retries = rollups_hourly.retries + excluded.retries,
           ms_total = rollups_hourly.ms_total + excluded.ms_total, cost_usd = rollups_hourly.cost_usd + excluded.cost_usd, tokens = rollups_hourly.tokens + excluded.tokens`,
        [e.tenantId, info.workflow, info.bundleId, e.nodeId, hour.toISOString(), delta.runs, delta.ok, delta.failed, delta.retries, delta.ms, delta.cost, delta.tokens],
      )
    }
  }

  /** Per box, per hour (or day). */
  async byBox(tenantId: string, q: { workflow: string; bundleId?: string; from?: Date; to?: Date; bucket?: 'hour' | 'day' }): Promise<BoxRollup[]> {
    const rows = await this.root.forTenant(tenantId).query(
      `select node_id, date_trunc($5, hour) as bucket, sum(runs)::int as runs, sum(ok)::int as ok, sum(failed)::int as failed, sum(retries)::int as retries,
              sum(ms_total)::float as ms, sum(cost_usd)::float as cost, sum(tokens)::int as tokens
       from rollups_hourly where workflow = $1 and ($2::text is null or bundle_id = $2)
         and ($3::timestamptz is null or hour >= $3) and ($4::timestamptz is null or hour <= $4)
       group by node_id, bucket order by bucket, node_id`,
      [q.workflow, q.bundleId ?? null, q.from?.toISOString() ?? null, q.to?.toISOString() ?? null, q.bucket ?? 'hour'],
    )
    return rows.map((r) => ({ nodeId: r.node_id, hour: new Date(r.bucket).toISOString(), runs: r.runs, ok: r.ok, failed: r.failed, retries: r.retries, avgMs: r.ok ? r.ms / r.ok : 0, costUsd: r.cost, tokens: r.tokens }))
  }

  /** Numbers for a workflow over a window: runs, success rate, cost, waiting on people. */
  async workflowSummary(tenantId: string, workflow: string, since?: Date) {
    const db = this.root.forTenant(tenantId)
    const runs = await db.query(
      `select status, count(*)::int as n, coalesce(sum(cost_usd),0)::float as cost from runs where workflow = $1 and mode = 'live' and ($2::timestamptz is null or created_at >= $2) group by status`,
      [workflow, since?.toISOString() ?? null],
    )
    const by = Object.fromEntries(runs.map((r) => [r.status, r.n]))
    const finished = by.finished ?? 0
    const failed = by.failed ?? 0
    const waiting = (await db.query(`select count(*)::int as n, coalesce(min(asked_at), now()) as oldest from reviews v where v.status = 'asked' and not exists (select 1 from runs r where r.id = v.run_id and r.mode <> 'live') and v.workflow = $1`, [workflow]))[0]
    return {
      workflow,
      runs: Object.values(by).reduce((a: number, b) => a + (b as number), 0),
      finished, failed, waiting: by.waiting ?? 0, running: (by.running ?? 0) + (by.queued ?? 0),
      successRate: finished + failed ? finished / (finished + failed) : null,
      costUsd: runs.reduce((a, r) => a + r.cost, 0),
      openReviews: waiting.n as number,
      oldestReviewAgeMs: waiting.n ? Date.now() - new Date(waiting.oldest).getTime() : 0,
    }
  }

  /**
   * Live runs of several bundles side by side (the canary against live): runs, how they ended, how many needed a
   * person, box retries per run, review corrections, cost and time per run. From the runs and box tables, live runs only.
   */
  async compareLive(tenantId: string, workflow: string, bundleIds: string[], since?: Date) {
    if (!bundleIds.length) return []
    const db = this.root.forTenant(tenantId)
    const rows = await db.query(
      `select r.bundle_id, count(*)::int as runs,
              count(*) filter (where r.status = 'finished')::int as finished,
              count(*) filter (where r.status = 'failed')::int as failed,
              count(*) filter (where r.status = 'waiting')::int as waiting,
              count(*) filter (where exists (select 1 from reviews v where v.run_id = r.id))::int as asked_person,
              count(*) filter (where exists (select 1 from feedback f where f.run_id = r.id))::int as corrected,
              coalesce(sum((select coalesce(sum(n.attempt - 1), 0) from node_runs n where n.run_id = r.id)), 0)::int as retries,
              coalesce(avg(r.cost_usd), 0)::float as avg_cost,
              coalesce(avg(extract(epoch from (r.finished_at - r.started_at)) * 1000) filter (where r.finished_at is not null), 0)::float as avg_ms
       from runs r where r.workflow = $1 and r.mode = 'live' and r.bundle_id = any($2::text[]) and ($3::timestamptz is null or r.created_at >= $3)
       group by r.bundle_id`,
      [workflow, bundleIds, since?.toISOString() ?? null],
    )
    return bundleIds.map((id) => {
      const r: Record<string, any> = rows.find((x) => x.bundle_id === id) ?? {}
      const runs = Number(r?.runs ?? 0)
      const rate = (k: string) => (runs ? Number(r[k]) / runs : null)
      return {
        bundleId: id, runs, finished: Number(r?.finished ?? 0), failed: Number(r?.failed ?? 0), waiting: Number(r?.waiting ?? 0),
        finishedRate: rate('finished'), personRate: rate('asked_person'), correctionRate: rate('corrected'),
        retriesPerRun: runs ? Number(r.retries) / runs : null, avgCostUsd: runs ? Number(r.avg_cost) : null, avgMs: runs ? Math.round(Number(r.avg_ms)) : null,
      }
    })
  }

  /** Alert rules from the architecture: review waiting too long, success rate below the previous bundle. */
  async alerts(tenantId: string, o: { reviewWaitingHours?: number; dropPoints?: number; minRuns?: number } = {}) {
    const db = this.root.forTenant(tenantId)
    const out: { type: string; workflow?: string; message: string }[] = []
    const old = await db.query(`select v.workflow, count(*)::int as n from reviews v where v.status = 'asked' and not exists (select 1 from runs r where r.id = v.run_id and r.mode <> 'live') and v.asked_at < now() - ($1 || ' hours')::interval group by v.workflow`, [String(o.reviewWaitingHours ?? 24)])
    for (const r of old) out.push({ type: 'review_waiting', workflow: r.workflow, message: `${r.n} review(s) waiting more than ${o.reviewWaitingHours ?? 24} hours` })
    const live = await db.query(`select workflow, label, bundle_id from bundle_labels where label = 'live'`)
    for (const l of live) {
      const prev = (await db.query(`select previous_bundle_id from label_history where workflow = $1 and label = 'live' and bundle_id = $2 and kind = 'set' and previous_bundle_id is distinct from bundle_id order by id desc limit 1`, [l.workflow, l.bundle_id]))[0]?.previous_bundle_id
      if (!prev) continue
      const rate = async (b: string) => {
        const r = (await db.query(`select count(*) filter (where status = 'finished')::int as ok, count(*) filter (where status in ('finished','failed'))::int as done from (select status from runs where bundle_id = $1 and mode = 'live' and status in ('finished','failed') order by created_at desc limit 500) newest`, [b]))[0]
        return { rate: r.done ? r.ok / r.done : null, done: r.done as number }
      }
      const [cur, before] = await Promise.all([rate(l.bundle_id), rate(prev)])
      if (cur.rate !== null && before.rate !== null && cur.done >= (o.minRuns ?? 5) && before.rate - cur.rate >= (o.dropPoints ?? 5) / 100) {
        out.push({ type: 'success_rate_drop', workflow: l.workflow, message: `success ${(cur.rate * 100).toFixed(0)}% on the live bundle vs ${(before.rate * 100).toFixed(0)}% on the previous one` })
      }
    }
    return out
  }
}
