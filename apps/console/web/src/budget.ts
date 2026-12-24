/** The hard limit on a workspace's spend for one UTC day, as the budget routes keep it. */

export interface LimitRow { scope: string; scope_ref: string; max_cost_usd: number | string | null; max_tokens: number | string | null; max_steps: number | string | null; max_seconds: number | string | null }

export const dailyLimit = <T extends { scope: string; scope_ref: string }>(rows: T[]): T | undefined => rows.find((r) => r.scope === 'tenant-day' && !r.scope_ref)

/**
 * What to save for the amount typed. Saving replaces the whole row, so every other limit is sent back. An empty field means no
 * cost limit. Undefined when the amount is not a number above zero.
 */
export function budgetBody(current: LimitRow | undefined, dollars: string): Record<string, number> | undefined {
  const typed = dollars.trim()
  const cost = Number(typed)
  if (typed && !(Number.isFinite(cost) && cost > 0)) return undefined
  const kept = { maxTokens: current?.max_tokens, maxSteps: current?.max_steps, maxSeconds: current?.max_seconds }
  return {
    ...(typed ? { maxCostUsd: cost } : {}),
    ...Object.fromEntries(Object.entries(kept).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => [k, Number(v)])),
  }
}
