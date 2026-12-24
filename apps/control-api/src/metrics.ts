import { statfs } from 'node:fs/promises'
import { HeartbeatService } from '@ap/services'
import type { DatabaseRoot, PoolStats } from '@ap/ports'
import { instanceName } from './beats.ts'
import { oldestWaiting, recentModelCalls, recentRuns } from './operator.ts'

/**
 * Numbers for a Prometheus scrape, all gauges. "recent" is the last 15 minutes of live runs. One target, the API: what
 * the workers did is in the database, and each worker's pool is in its heartbeat. Workspace id, workflow, box and model
 * names are labels; no run id, customer or personal detail is.
 */

export interface Metric {
  name: string
  help: string
  samples: { labels?: Record<string, string>; value: number }[]
}

const escape = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')

export function renderMetrics(metrics: Metric[]): string {
  return metrics
    .map((m) => {
      const samples = m.samples.map((s) => {
        const labels = Object.entries(s.labels ?? {}).map(([k, v]) => `${k}="${escape(v)}"`)
        return `${m.name}${labels.length ? `{${labels.join(',')}}` : ''} ${s.value}\n`
      })
      return `# HELP ${m.name} ${m.help}\n# TYPE ${m.name} gauge\n${samples.join('')}`
    })
    .join('')
}

const one = (name: string, help: string, value: number): Metric => ({ name, help, samples: [{ value }] })

const poolSamples = (process: string, instance: string, s: PoolStats): Metric['samples'] =>
  (['total', 'idle', 'waiting'] as const).map((state) => ({ labels: { process, instance, state }, value: s[state] }))

const POOL = { name: 'ap_db_pool_connections', help: 'Database connections of a process.' }

async function fromDatabase(root: DatabaseRoot): Promise<{ metrics: Metric[]; pools: Metric['samples'] }> {
  // one at a time, so a scrape holds one connection of the pool
  const queued = await root.query(`select status, count(*)::int as n from queue_messages where queue = 'runs' and status in ('ready','active','failed') group by status`)
  const oldest = await oldestWaiting(root)
  const beats = await new HeartbeatService(root).ages()
  const current = await root.query(`select status, count(*)::int as n from runs where status in ('queued','running','waiting') and mode = 'live' group by status`)
  const ended = await recentRuns(root)
  const boxes = await root.query(
    `select tenant_id, workflow, node_id, sum(ok)::int as ok, sum(failed)::int as failed, sum(ms_total)::float8 as ms from rollups_hourly
      where hour >= date_trunc('hour', now()) - interval '1 hour' group by 1,2,3 order by 1,2,3`,
  )
  const calls = await recentModelCalls(root)
  const cost = await root.query(`select coalesce(sum(cost_usd), 0)::float8 as usd from usage_daily where day = (now() at time zone 'utc')::date`)
  const undelivered = await root.query(`select count(*)::int as n from alerts a, jsonb_array_elements(a.delivery) d where a.fired_at > now() - interval '15 minutes' and d->>'ok' = 'false'`)
  const notices = await root.query(`select count(*)::int as n from review_notices where status = 'failed'`)
  const size = await root.query(`select pg_database_size(current_database()) as bytes`)

  const byStatus = (rows: any[], statuses: string[]) => statuses.map((status) => ({ labels: { status }, value: Number(rows.find((r) => r.status === status)?.n ?? 0) }))
  const box = (r: any) => ({ workspace: r.tenant_id as string, workflow: r.workflow as string, box: r.node_id as string })
  const models = [...new Set(calls.map((c) => c.model))]
  const metrics: Metric[] = [
    { name: 'ap_queue_jobs', help: 'Run jobs in the queue.', samples: byStatus(queued, ['ready', 'active', 'failed']) },
    one('ap_queue_oldest_waiting_seconds', 'How long the oldest job that could run now has waited.', Math.round(oldest)),
    one('ap_workers', 'Workers that beat in the last 2 minutes.', beats.filter((b) => b.name === 'worker' && b.age < 120).length),
    { name: 'ap_heartbeat_age_seconds', help: 'Seconds since the last sign of life.', samples: beats.map((b) => ({ labels: { name: b.name, instance: b.instance }, value: Math.round(b.age) })) },
    {
      name: 'ap_timer_failures',
      help: 'Workspaces that failed in the last pass of a timer.',
      samples: beats.filter((b) => typeof b.detail.failures === 'number').map((b) => ({ labels: { timer: b.name.replace('timer:', '') }, value: b.detail.failures as number })),
    },
    { name: 'ap_runs_current', help: 'Live runs that are not over.', samples: byStatus(current, ['queued', 'running', 'waiting']) },
    { name: 'ap_runs_recent', help: 'Live runs that ended recently.', samples: ['finished', 'failed', 'cancelled'].map((result) => ({ labels: { result }, value: ended[result] ?? 0 })) },
    {
      name: 'ap_box_runs_recent',
      help: 'Box runs in this hour and the one before.',
      samples: boxes.flatMap((r) => [{ labels: { ...box(r), result: 'ok' }, value: r.ok as number }, { labels: { ...box(r), result: 'failed' }, value: r.failed as number }]),
    },
    { name: 'ap_box_seconds_avg', help: 'Average time of a box that succeeded, same hours.', samples: boxes.filter((r) => r.ok > 0).map((r) => ({ labels: box(r), value: Number(r.ms) / r.ok / 1000 })) },
    { name: 'ap_model_calls_recent', help: 'Model calls of live runs, recently.', samples: calls.map((c) => ({ labels: { model: c.model, result: c.error ? 'error' : 'ok' }, value: c.calls })) },
    { name: 'ap_model_fallbacks_recent', help: 'Recent model calls answered by a fallback.', samples: models.map((model) => ({ labels: { model }, value: calls.filter((c) => c.model === model).reduce((a, c) => a + c.fallbacks, 0) })) },
    one('ap_model_cost_usd_today', 'Model cost of the UTC day.', Number(cost[0].usd)),
    one('ap_alert_deliveries_failed_recent', 'Recent workspace alerts that could not be delivered.', Number(undelivered[0].n)),
    one('ap_review_notices_failed', 'Review notices that could not be sent.', Number(notices[0].n)),
    one('ap_database_bytes', 'Size of the database.', Number(size[0].bytes)),
  ]
  const pools = beats.filter((b) => b.name === 'worker' && b.age < 120 && b.detail.pool).flatMap((b) => poolSamples('worker', b.instance, b.detail.pool as PoolStats))
  return { metrics, pools }
}

/** The text of one scrape. The database part is kept 10 s, and concurrent scrapes share the one read in flight. */
export function metricsReader(root: DatabaseRoot, o: { timeoutMs?: number; filesDir?: string } = {}) {
  let inFlight: ReturnType<typeof fromDatabase> | undefined
  let kept: { at: number; value: Awaited<ReturnType<typeof fromDatabase>> } | undefined

  const read = () =>
    (inFlight ??= fromDatabase(root)
      .then((value) => {
        kept = { at: Date.now(), value }
        return value
      })
      .finally(() => (inFlight = undefined)))

  return async (): Promise<string> => {
    let db = kept && Date.now() - kept.at < 10_000 ? kept.value : undefined
    if (!db) {
      let timer: NodeJS.Timeout | undefined
      // a query cannot be taken back, so it is left to finish and the scrape answers without it
      db = await Promise.race([read().catch(() => undefined), new Promise<undefined>((r) => (timer = setTimeout(r, o.timeoutMs ?? 3000, undefined)))])
      clearTimeout(timer)
    }
    const metrics: Metric[] = [one('ap_database_up', 'Whether the database answered.', db ? 1 : 0), ...(db?.metrics ?? [])]
    const own = root.stats?.()
    const pools = [...(own ? poolSamples('api', instanceName(), own) : []), ...(db?.pools ?? [])]
    metrics.push({ ...POOL, samples: pools })
    const filesDir = o.filesDir ?? process.env.AP_FILES_DIR
    if (filesDir) {
      const s = await statfs(filesDir).catch(() => undefined)
      if (s) metrics.push(one('ap_disk_free_bytes', 'Free space where files are kept.', s.bavail * s.bsize), one('ap_disk_total_bytes', 'Size of that disk.', s.blocks * s.bsize))
    }
    return renderMetrics(metrics)
  }
}
