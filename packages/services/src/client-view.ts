import { workingValue, type DatabaseRoot } from '@ap/ports'
import { reviewTerms, votesFor } from './review-votes.ts'

const iso = (d: unknown) => (d ? new Date(d as any).toISOString() : null)
const DAY = 24 * 3600_000
/** A run that waits for a time, a message or another run does not need the client: it is still being worked on. */
const STATUS = `case when r.status = 'waiting' and exists (select 1 from run_waits w where w.tenant_id = r.tenant_id and w.id = r.waiting_on and w.kind <> 'person') then 'running' else r.status end`

/** The words a client sees for a run's state. */
export function clientStatus(s: string): 'working' | 'needs-you' | 'done' | 'problem' | 'stopped' {
  if (s === 'queued' || s === 'running') return 'working'
  if (s === 'waiting') return 'needs-you'
  if (s === 'finished') return 'done'
  if (s === 'failed') return 'problem'
  return 'stopped'
}

/**
 * What a client sees: status, runs, the review queue, results and costs. Written as its own set of queries so
 * that nothing here can carry code, prompts, model names, raw errors, recorded calls or wiring. Only live runs
 * count; replays and test runs are the agency's business.
 */
export class ClientViewService {
  /** `support` is who a client asks for help (AP_SUPPORT_CONTACT): an address or a short line, or nothing. */
  constructor(private root: DatabaseRoot, private clock: { now(): Date } = { now: () => new Date() }, private support: string | null = null, private executionKey?: Buffer) {}

  /** One card per workflow: is it live, how did the last week go, what waits for the client. */
  async overview(tenantId: string) {
    const db = this.root.forTenant(tenantId)
    const since = new Date(this.clock.now().getTime() - 7 * DAY).toISOString()
    const live = await db.query(`select workflow, bundle_id from bundle_labels where label = 'live'`)
    // a workflow the agency is still trying (draft or staging only) is not the client's: it has to be live, or to have
    // really run for them. Test and replay runs are not mode 'live'.
    const ran = await db.query(`select distinct workflow from runs where mode = 'live'`)
    const names = [...new Set([...ran.map((r) => r.workflow as string), ...live.map((r) => r.workflow as string)])].sort()
    const stats = await db.query(
      `select workflow,
         count(*)::int as runs,
         count(*) filter (where status = 'finished')::int as finished,
         count(*) filter (where status = 'failed')::int as failed,
         count(*) filter (where status = 'waiting')::int as waiting,
         count(*) filter (where status in ('queued','running'))::int as working,
         coalesce(sum(cost_usd), 0)::float as cost, max(created_at) as last_run
       from (select r.workflow, r.cost_usd, r.created_at, ${STATUS} as status from runs r where r.mode = 'live' and r.created_at >= $1::timestamptz) r group by workflow`,
      [since],
    )
    const open = await db.query(`select v.workflow, count(*)::int as n from reviews v where v.status = 'asked' and not exists (select 1 from runs r where r.id = v.run_id and r.mode <> 'live') group by v.workflow`)
    return {
      support: this.support,
      workflows: names.map((name) => {
        const s = stats.find((r) => r.workflow === name)
        const settled = (s?.finished ?? 0) + (s?.failed ?? 0)
        return {
          name,
          live: live.some((r) => r.workflow === name),
          last7Days: {
            runs: s?.runs ?? 0, done: s?.finished ?? 0, problems: s?.failed ?? 0, waitingForYou: s?.waiting ?? 0, working: s?.working ?? 0,
            successRate: settled ? (s!.finished as number) / settled : null, costUsd: Number(s?.cost ?? 0), lastRunAt: iso(s?.last_run),
          },
          openReviews: open.find((r) => r.workflow === name)?.n ?? 0,
        }
      }),
      openReviews: open.reduce((n, r) => n + r.n, 0),
    }
  }

  async runs(tenantId: string, f: { workflow?: string; status?: string; limit?: number; offset?: number } = {}) {
    const statuses = f.status ? { 'needs-you': ['waiting'], working: ['queued', 'running'], done: ['finished'], problem: ['failed'], stopped: ['cancelled'] }[f.status] ?? [f.status] : null
    const rows = await this.root.forTenant(tenantId).query(
      `select * from (select r.id, r.workflow, ${STATUS} as status, r.customer, r.cost_usd, r.created_at, r.finished_at from runs r where r.mode = 'live') r
       where ($1::text is null or workflow = $1) and ($2::text[] is null or status = any($2::text[]))
       order by created_at desc, id desc limit $3 offset $4`,
      [f.workflow ?? null, statuses, Math.min(Math.max(f.limit || 50, 1), 200), Math.max(f.offset || 0, 0)],
    )
    return rows.map((r) => ({ id: r.id as string, workflow: r.workflow as string, state: clientStatus(r.status), customer: (r.customer ?? null) as string | null, costUsd: Number(r.cost_usd), startedAt: iso(r.created_at)!, finishedAt: iso(r.finished_at) }))
  }

  /**
   * One run: the steps in plain words with their state, what came out, and the questions that were asked. Never the inputs,
   * prompts or errors of a step. As in the review list, a question that waits for an answer carries the real values.
   */
  async run(tenantId: string, runId: string) {
    const db = this.root.forTenant(tenantId)
    const r = (await db.query(`select r.id, r.workflow, r.bundle_id, ${STATUS} as status, r.customer, r.output, r.cost_usd, r.created_at, r.finished_at from runs r where r.id = $1 and r.mode = 'live'`, [runId]))[0]
    if (!r) return undefined
    const bundle = r.bundle_id ? (await db.query('select ir from bundles where id = $1', [r.bundle_id]))[0] : undefined
    const label = (id: string) => String(bundle?.ir?.nodes?.[id]?.label ?? id)
    // A turn of a conversation with an assistant: this view gives the answer and nothing of how it was made. The
    // passages, the steps, the searched question and the settings of the assistant (its instructions and model) are in
    // the output of the run, and they stay behind the permissions of conversations and of runs.
    const boxes = Object.entries((bundle?.ir?.nodes ?? {}) as Record<string, { use?: string }>)
    const chat = boxes.some(([, n]) => n.use === 'triggers/chat')
    const answers = boxes.filter(([, n]) => n.use === 'agents/assistant').map(([id]) => r.output?.nodes?.[id]?.answer).filter((a): a is string => typeof a === 'string')
    const result = chat ? { answer: answers.at(-1) ?? null } : (r.output ?? null)
    const nodes = await db.query('select node_id, visit, status, started_at, finished_at from node_runs where run_id = $1 order by started_at, visit', [runId])
    const reviews = await db.query('select id, node_id, status, question, data, private_data, answer, answered_by, asked_at, answered_at, due_at, escalated_at, escalate_to, need from reviews where run_id = $1 order by asked_at', [runId])
    const votes = await votesFor(db, reviews)
    // a step that asked a person is still stored as running, so its open question says that it waits
    const asking = new Set(reviews.filter((x) => x.status === 'asked').map((x) => x.node_id))
    const nodeState = (s: string, id: string) => (s === 'ok' || s === 'finished' ? 'done' : s === 'failed' ? 'problem' : r.status === 'cancelled' || r.status === 'failed' ? 'stopped' : s === 'waiting' || asking.has(id) ? 'needs-you' : 'working')
    return {
      id: r.id as string, workflow: r.workflow as string, state: clientStatus(r.status), customer: (r.customer ?? null) as string | null,
      costUsd: Number(r.cost_usd), startedAt: iso(r.created_at)!, finishedAt: iso(r.finished_at),
      note: r.status === 'failed' ? 'This run could not finish. Contact your agency if you need it looked at.' : null,
      support: this.support,
      steps: nodes.map((n) => ({ name: label(n.node_id), state: nodeState(n.status, n.node_id), startedAt: iso(n.started_at), finishedAt: iso(n.finished_at) })),
      result: r.status === 'finished' ? result : null,
      reviews: reviews.map((x) => ({ id: x.id as string, step: label(x.node_id), state: x.status === 'asked' ? 'open' : x.status === 'expired' ? 'expired' : 'answered', question: x.question as string | null, data: x.status === 'asked' ? workingValue([tenantId, x.id, 'data'], x.data, x.private_data, this.executionKey) : x.data, answer: x.answer, answeredBy: (x.answered_by ?? null) as string | null, askedAt: iso(x.asked_at)!, answeredAt: iso(x.answered_at), ...reviewTerms(x, votes) })),
    }
  }

  /** Spend: today, each of the last days, and by workflow. The daily limit is shown so the client sees how close they are. */
  async costs(tenantId: string, days = 30) {
    const db = this.root.forTenant(tenantId)
    const now = this.clock.now()
    const from = new Date(now.getTime() - (days - 1) * DAY).toISOString().slice(0, 10)
    const daily = await db.query(
      `select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as runs, coalesce(sum(cost_usd),0)::float as cost_usd
       from runs where mode = 'live' and created_at >= $1::timestamptz group by 1 order by 1`,
      [`${from}T00:00:00Z`],
    )
    const by = await db.query(
      `select workflow, count(*)::int as runs, coalesce(sum(cost_usd),0)::float as cost from runs where mode = 'live' and created_at >= $1::timestamptz group by workflow order by cost desc`,
      [new Date(now.getTime() - days * DAY).toISOString()],
    )
    const lim = (await db.query(`select max_cost_usd from budgets where scope = 'tenant-day' and scope_ref = ''`))[0]
    const today = now.toISOString().slice(0, 10)
    const t = daily.find((d) => d.day === today)
    return {
      days,
      today: { costUsd: Number(t?.cost_usd ?? 0), runs: Number(t?.runs ?? 0), dailyLimitUsd: lim?.max_cost_usd ?? null },
      daily: daily.map((d) => ({ day: d.day as string, costUsd: Number(d.cost_usd), runs: Number(d.runs) })),
      byWorkflow: by.map((w) => ({ workflow: w.workflow as string, runs: w.runs as number, costUsd: Number(w.cost) })),
      totalUsd: by.reduce((n, w) => n + Number(w.cost), 0),
    }
  }
}
