import { workingValue } from './recording.ts'
import { endWait } from './waits.ts'
import type { Database } from './index.ts'

/**
 * Runs that a box of another run started (`runs.caller_run_id`). With `caller_wait_id` the caller waits for the end;
 * without it the two only know of each other. The engine starts them, and the engine and the services end them.
 */
export interface CalledResult {
  runId: string
  status: 'finished' | 'failed' | 'cancelled'
  /** What the run gave: `{ nodes: { <box>: ... } }`. */
  output?: unknown
  error?: string
}

/**
 * Tells the caller that a run is over, by ending the wait it has for it. Returns the wait when this call ended it; then
 * the caller has to be woken. A stop before this, or before the wake-up, is repaired by the sweep for lost runs.
 */
export async function endCallerWait(db: Database, tenantId: string, runId: string, key?: Buffer): Promise<{ runId: string; waitId: string } | undefined> {
  const [r] = await db.query(`select status, output, private_output, error, caller_run_id, caller_wait_id from runs where id = $1 and caller_wait_id is not null and status in ('finished','failed','cancelled')`, [runId])
  if (!r) return undefined
  const result: CalledResult = {
    runId, status: r.status,
    ...(r.status === 'finished' ? { output: workingValue([tenantId, runId, 'output'], r.output, r.private_output, key) } : { error: r.error ?? (r.status === 'cancelled' ? 'it was cancelled' : 'it failed') }),
  }
  return (await endWait(db, tenantId, r.caller_wait_id, { state: 'answered', result }, key)) ? { runId: r.caller_run_id, waitId: r.caller_wait_id } : undefined
}

/** What the runs a run waited for have spent, and the runs those waited for: it counts for the limits of the first one. */
export async function spentBelow(db: Database, runId: string): Promise<{ costUsd: number; tokens: number }> {
  const [r] = await db.query(
    `with recursive below as (
       select id, cost_usd, tokens from runs where caller_run_id = $1 and caller_wait_id is not null
       union all select r.id, r.cost_usd, r.tokens from runs r join below b on r.caller_run_id = b.id where r.caller_wait_id is not null
     ) select coalesce(sum(cost_usd), 0)::float8 as cost, coalesce(sum(tokens), 0)::float8 as tokens from below`,
    [runId],
  )
  return { costUsd: Number(r!.cost), tokens: Number(r!.tokens) }
}
