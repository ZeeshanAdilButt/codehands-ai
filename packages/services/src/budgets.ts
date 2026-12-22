import { BudgetExceeded } from '@ap/core'
import type { BudgetGuard, BudgetLimits, Clock, DatabaseRoot } from '@ap/ports'

/**
 * Limits on tokens, cost, steps and time. Per run (a workflow's row, else the tenant default) and per
 * tenant per day. The run limits are checked by the harness after every call and box; the daily limit is
 * checked before every model call.
 */
export class BudgetService implements BudgetGuard {
  constructor(private root: DatabaseRoot, private clock: Clock = { now: () => new Date() }, private defaults: { perRun?: BudgetLimits } = {}) {}

  async set(tenantId: string, scope: 'run' | 'tenant-day', l: BudgetLimits & { scopeRef?: string }): Promise<void> {
    await this.root.forTenant(tenantId).query(
      `insert into budgets (tenant_id, scope, scope_ref, max_cost_usd, max_tokens, max_steps, max_seconds) values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (tenant_id, scope, scope_ref) do update set max_cost_usd = excluded.max_cost_usd, max_tokens = excluded.max_tokens,
         max_steps = excluded.max_steps, max_seconds = excluded.max_seconds`,
      [tenantId, scope, l.scopeRef ?? '', l.maxCostUsd ?? null, l.maxTokens ?? null, l.maxSteps ?? null, l.maxSeconds ?? null],
    )
  }

  async list(tenantId: string) {
    return this.root.forTenant(tenantId).query('select scope, scope_ref, max_cost_usd, max_tokens, max_steps, max_seconds from budgets order by scope, scope_ref')
  }

  async runLimits(tenantId: string, workflow: string): Promise<BudgetLimits> {
    const rows = await this.root.forTenant(tenantId).query(`select scope_ref, max_cost_usd, max_tokens, max_steps, max_seconds from budgets where scope = 'run' and scope_ref in ($1, '')`, [workflow])
    const r = rows.find((x) => x.scope_ref === workflow) ?? rows.find((x) => x.scope_ref === '')
    if (!r) return { ...(this.defaults.perRun ?? {}) }
    return { maxCostUsd: r.max_cost_usd ?? undefined, maxTokens: r.max_tokens ?? undefined, maxSteps: r.max_steps ?? undefined, maxSeconds: r.max_seconds ?? undefined }
  }

  private day(): string {
    return this.clock.now().toISOString().slice(0, 10)
  }

  async usageToday(tenantId: string) {
    const r = (await this.root.forTenant(tenantId).query('select cost_usd, tokens, runs from usage_daily where day = $1', [this.day()]))[0]
    return { costUsd: Number(r?.cost_usd ?? 0), tokens: Number(r?.tokens ?? 0), runs: Number(r?.runs ?? 0) }
  }

  async checkTenant(tenantId: string): Promise<void> {
    const db = this.root.forTenant(tenantId)
    const lim = (await db.query(`select max_cost_usd, max_tokens from budgets where scope = 'tenant-day' and scope_ref = ''`))[0]
    if (!lim) return
    const u = await this.usageToday(tenantId)
    let why: string | undefined
    if (lim.max_cost_usd != null && u.costUsd >= lim.max_cost_usd) why = `tenant spent ${u.costUsd.toFixed(4)} USD today, the daily limit is ${lim.max_cost_usd}`
    else if (lim.max_tokens != null && u.tokens >= lim.max_tokens) why = `tenant used ${u.tokens} tokens today, the daily limit is ${lim.max_tokens}`
    if (why) {
      await db.query(`insert into audit_log (tenant_id, actor, action, detail) values ($1,'system','budget.exceeded',$2::jsonb)`, [tenantId, JSON.stringify({ scope: 'tenant-day', why })])
      throw new BudgetExceeded(why)
    }
  }

  async record(tenantId: string, u: { costUsd: number; tokens: number; runs?: number }): Promise<void> {
    await this.root.forTenant(tenantId).query(
      `insert into usage_daily (tenant_id, day, cost_usd, tokens, runs) values ($1,$2,$3,$4,$5)
       on conflict (tenant_id, day) do update set cost_usd = usage_daily.cost_usd + excluded.cost_usd,
         tokens = usage_daily.tokens + excluded.tokens, runs = usage_daily.runs + excluded.runs`,
      [tenantId, this.day(), u.costUsd, u.tokens, u.runs ?? 0],
    )
  }
}
