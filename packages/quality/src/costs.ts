import { NotFoundError, newId } from '@ap/core'
import type { Clock, DatabaseRoot } from '@ap/ports'
import { QualityError } from './util.ts'

export type BudgetScope = 'tenant' | 'workflow' | 'client'
export type BudgetPeriod = 'day' | 'month'
export type BudgetState = 'ok' | 'warning' | 'exceeded'

const round = (n: number, d = 6) => Math.round(n * 10 ** d) / 10 ** d

/**
 * Cost views over runs and box visits, and budgets that warn before they stop anything. The hard limits that stop
 * a run stay in the core budget service; these budgets are for watching spend per tenant, workflow or client
 * (a client is the run's `customer`) per day or month, and warn at a set percent.
 */
export class CostService {
  constructor(private root: DatabaseRoot, private clock: Clock = { now: () => new Date() }) {}

  /** Cost per run, box, model, client and day for a window. Replay runs are left out unless asked for. */
  async dashboard(tenantId: string, q: { from?: Date; to?: Date; workflow?: string; customer?: string; includeReplays?: boolean; topRuns?: number } = {}) {
    const db = this.root.forTenant(tenantId)
    const to = q.to ?? this.clock.now()
    const from = q.from ?? new Date(to.getTime() - 30 * 86400_000)
    const where = `r.created_at >= $1 and r.created_at <= $2 and ($3::text is null or r.workflow = $3) and ($4::text is null or r.customer = $4) and ($5::boolean or r.mode = 'live')`
    const args = [from.toISOString(), to.toISOString(), q.workflow ?? null, q.customer ?? null, q.includeReplays ?? false]
    const total = (await db.query(`select count(*)::int as runs, coalesce(sum(r.cost_usd),0)::float as cost, coalesce(sum(r.tokens),0)::bigint::float as tokens from runs r where ${where}`, args))[0]
    const perDay = await db.query(`select to_char(date_trunc('day', r.created_at at time zone 'UTC'), 'YYYY-MM-DD') as day, count(*)::int as runs, sum(r.cost_usd)::float as cost, sum(r.tokens)::bigint::float as tokens from runs r where ${where} group by 1 order by 1`, args)
    const perBox = await db.query(
      `select r.workflow, n.node_id, count(*)::int as visits, sum(n.cost_usd)::float as cost, sum(n.tokens_in + n.tokens_out)::bigint::float as tokens
       from node_runs n join runs r on r.id = n.run_id where ${where} group by r.workflow, n.node_id order by cost desc, n.node_id`, args)
    const perModel = await db.query(
      `select coalesce(n.model, 'none') as model, count(*)::int as calls, sum(n.cost_usd)::float as cost, sum(n.tokens_in)::bigint::float as tokens_in, sum(n.tokens_out)::bigint::float as tokens_out, sum(n.tokens_cached)::bigint::float as tokens_cached, sum(n.tokens_cache_write)::bigint::float as tokens_cache_write
       from node_runs n join runs r on r.id = n.run_id where ${where} and n.model is not null group by 1 order by cost desc, 1`, args)
    const perClient = await db.query(`select coalesce(r.customer, '(none)') as client, count(*)::int as runs, sum(r.cost_usd)::float as cost from runs r where ${where} group by 1 order by cost desc, 1`, args)
    const perWorkflow = await db.query(`select r.workflow, count(*)::int as runs, sum(r.cost_usd)::float as cost from runs r where ${where} group by 1 order by cost desc, 1`, args)
    const top = await db.query(`select r.id, r.workflow, r.customer, r.status, r.cost_usd::float as cost, r.tokens from runs r where ${where} order by r.cost_usd desc, r.created_at desc limit ${Math.min(q.topRuns ?? 10, 100)}`, args)
    return {
      from: from.toISOString(), to: to.toISOString(),
      total: { runs: total.runs as number, costUsd: round(total.cost), tokens: total.tokens as number, perRunUsd: total.runs ? round(total.cost / total.runs) : 0 },
      perDay: perDay.map((r) => ({ day: r.day as string, runs: r.runs as number, costUsd: round(r.cost ?? 0), tokens: r.tokens as number })),
      perBox: perBox.map((r) => ({ workflow: r.workflow as string, nodeId: r.node_id as string, visits: r.visits as number, costUsd: round(r.cost ?? 0), tokens: r.tokens as number })),
      perModel: perModel.map((r) => ({ model: r.model as string, calls: r.calls as number, costUsd: round(r.cost ?? 0), tokensIn: r.tokens_in as number, tokensOut: r.tokens_out as number, cachedTokens: r.tokens_cached as number, cacheWriteTokens: r.tokens_cache_write as number })),
      perClient: perClient.map((r) => ({ client: r.client as string, runs: r.runs as number, costUsd: round(r.cost ?? 0) })),
      perWorkflow: perWorkflow.map((r) => ({ workflow: r.workflow as string, runs: r.runs as number, costUsd: round(r.cost ?? 0) })),
      topRuns: top.map((r) => ({ runId: r.id as string, workflow: r.workflow as string, customer: r.customer as string | null, status: r.status as string, costUsd: round(r.cost ?? 0), tokens: r.tokens as number })),
    }
  }

  // ---- budgets with warnings ----

  async setBudget(tenantId: string, b: { scope: BudgetScope; scopeRef?: string; period: BudgetPeriod; maxCostUsd: number; warnPercent?: number }): Promise<string> {
    if (!(b.maxCostUsd > 0)) throw new QualityError(400, 'maxCostUsd must be above zero')
    const warn = b.warnPercent ?? 80
    if (!Number.isInteger(warn) || warn < 1 || warn > 100) throw new QualityError(400, 'warnPercent must be a whole number from 1 to 100')
    if (b.scope !== 'tenant' && !b.scopeRef) throw new QualityError(400, `a ${b.scope} budget needs scopeRef (the ${b.scope} name)`)
    const db = this.root.forTenant(tenantId)
    const same = (await db.query('select id from cost_budgets where scope = $1 and scope_ref = $2 and period = $3', [b.scope, b.scopeRef ?? '', b.period]))[0]
    const id = same?.id ?? newId('cb')
    await db.query(
      `insert into cost_budgets (tenant_id, id, scope, scope_ref, period, max_cost_usd, warn_percent) values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (tenant_id, id) do update set max_cost_usd = excluded.max_cost_usd, warn_percent = excluded.warn_percent`,
      [tenantId, id, b.scope, b.scopeRef ?? '', b.period, b.maxCostUsd, warn],
    )
    return id
  }

  async removeBudget(tenantId: string, id: string): Promise<void> {
    if (!(await this.root.forTenant(tenantId).query('delete from cost_budgets where id = $1 returning id', [id])).length) throw new NotFoundError(`budget ${id} not found`)
  }

  private periodStart(period: BudgetPeriod): Date {
    const n = this.clock.now()
    return period === 'day' ? new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate())) : new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1))
  }

  /** Every budget with what has been spent this period and its state: ok, warning (at the set percent) or exceeded. */
  async budgetStatus(tenantId: string) {
    const db = this.root.forTenant(tenantId)
    const rows = await db.query('select * from cost_budgets order by scope, scope_ref, period')
    const out = []
    for (const b of rows) {
      const col = b.scope === 'tenant' ? null : b.scope === 'workflow' ? 'workflow' : 'customer'
      const spent = (await db.query(
        `select coalesce(sum(cost_usd),0)::float as c from runs where mode = 'live' and created_at >= $1 and created_at <= $2 ${col ? `and ${col} = $3` : 'and $3::text is null'}`,
        [this.periodStart(b.period).toISOString(), this.clock.now().toISOString(), col ? b.scope_ref : null],
      ))[0].c as number
      const used = spent / b.max_cost_usd
      const state: BudgetState = used >= 1 ? 'exceeded' : used >= b.warn_percent / 100 ? 'warning' : 'ok'
      out.push({
        id: b.id as string, scope: b.scope as BudgetScope, scopeRef: (b.scope_ref as string) || null, period: b.period as BudgetPeriod, maxCostUsd: b.max_cost_usd as number,
        warnPercent: b.warn_percent as number, spentUsd: round(spent), usedPercent: round(used * 100, 1), state,
        message: state === 'ok' ? null : `${b.scope}${b.scope_ref ? ` "${b.scope_ref}"` : ''} has spent ${spent.toFixed(4)} of ${b.max_cost_usd} USD this ${b.period} (${(used * 100).toFixed(0)}%)`,
      })
    }
    return out
  }

  // ---- estimate for a new workflow ----

  /**
   * What a workflow will cost, from its test set. Each case's source run says how many tokens each box used and on which
   * model; price is the recorded cost, or tokens times the model's price in the Models table. `model` asks "what if every
   * model box ran on this model" (a price from the Models table, or `prices` given in the call).
   */
  async estimate(tenantId: string, q: { workflow: string; runsPerDay?: number; model?: string; prices?: Record<string, { inputPerMTok: number; outputPerMTok: number }>; caseIds?: string[] }) {
    const db = this.root.forTenant(tenantId)
    const cases = await db.query('select id, name, source_run_id from test_cases where workflow = $1 and ($2::text[] is null or id = any($2::text[])) and source_run_id is not null', [q.workflow, q.caseIds ?? null])
    if (!cases.length) throw new QualityError(400, `workflow ${q.workflow} has no test cases with a recorded run to estimate from; mark some runs as correct first`)
    const models = await db.query('select name, input_per_mtok, output_per_mtok from models')
    const price = (name: string | null | undefined) => (name ? q.prices?.[name] ?? (models.find((m) => m.name === name) && { inputPerMTok: models.find((m) => m.name === name)!.input_per_mtok as number, outputPerMTok: models.find((m) => m.name === name)!.output_per_mtok as number }) : undefined)
    const target = q.model ? price(q.model) : undefined
    if (q.model && !target) throw new QualityError(400, `no price for model "${q.model}": add it to the Models table or send it in "prices"`)
    const boxes = new Map<string, { cost: number; tokensIn: number; tokensOut: number; visits: number }>()
    const perCase: number[] = []
    for (const c of cases) {
      const nodes = await db.query('select node_id, model, tokens_in, tokens_out, cost_usd from node_runs where run_id = $1', [c.source_run_id])
      let runCost = 0
      for (const n of nodes) {
        let cost = n.cost_usd as number
        const p = n.model ? target ?? price(n.model) : undefined
        if (p && (target || !cost)) cost = ((n.tokens_in as number) * p.inputPerMTok + (n.tokens_out as number) * p.outputPerMTok) / 1_000_000
        runCost += cost
        const b = boxes.get(n.node_id) ?? { cost: 0, tokensIn: 0, tokensOut: 0, visits: 0 }
        b.cost += cost
        b.tokensIn += n.tokens_in
        b.tokensOut += n.tokens_out
        b.visits++
        boxes.set(n.node_id, b)
      }
      perCase.push(runCost)
    }
    const sorted = [...perCase].sort((a, b) => a - b)
    const mean = perCase.reduce((a, b) => a + b, 0) / perCase.length
    const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]
    const perDay = q.runsPerDay ? mean * q.runsPerDay : undefined
    return {
      workflow: q.workflow, basedOnCases: cases.length, model: q.model ?? null,
      perRunUsd: round(mean), p90PerRunUsd: round(pct(0.9)), maxPerRunUsd: round(sorted[sorted.length - 1]),
      perBox: [...boxes.entries()].map(([nodeId, b]) => ({ nodeId, costPerRunUsd: round(b.cost / cases.length), tokensInPerRun: Math.round(b.tokensIn / cases.length), tokensOutPerRun: Math.round(b.tokensOut / cases.length) })).sort((a, b) => b.costPerRunUsd - a.costPerRunUsd || a.nodeId.localeCompare(b.nodeId)),
      runsPerDay: q.runsPerDay ?? null,
      perDayUsd: perDay === undefined ? null : round(perDay),
      perMonthUsd: perDay === undefined ? null : round(perDay * 30),
      note: perCase.every((c) => c === 0) ? 'every recorded run cost zero (a fake or free model); add model prices in the Models table or pass "prices" for a real estimate' : null,
    }
  }
}
