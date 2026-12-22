/** Numbers shown on a box: its model, success rate, cost and runs. Built from the workflow and the per-box rollups. */
export interface BoxStat { model?: string; successRate?: number | null; costUsd?: number; runs?: number }

interface Rollup { nodeId: string; runs: number; ok: number; failed: number; costUsd: number }

/** Adds up the hourly rows of each box. `successRate` is null while a box has too few finished runs (under 3) to mean anything. */
export function boxStats(ir: { nodes: Record<string, { config?: { model?: unknown } }> } | undefined, byBox: Rollup[] | undefined): Record<string, BoxStat> {
  const out: Record<string, BoxStat> = {}
  for (const [id, n] of Object.entries(ir?.nodes ?? {})) {
    const m = n.config?.model
    if (typeof m === 'string' && m) out[id] = { model: m }
  }
  const sum = new Map<string, { runs: number; ok: number; failed: number; cost: number }>()
  for (const r of byBox ?? []) {
    const s = sum.get(r.nodeId) ?? { runs: 0, ok: 0, failed: 0, cost: 0 }
    s.runs += r.runs; s.ok += r.ok; s.failed += r.failed; s.cost += Number(r.costUsd ?? 0)
    sum.set(r.nodeId, s)
  }
  for (const [id, s] of sum) {
    const done = s.ok + s.failed
    out[id] = { ...out[id], runs: s.runs, costUsd: s.cost, successRate: done >= 3 ? s.ok / done : null }
  }
  return out
}
