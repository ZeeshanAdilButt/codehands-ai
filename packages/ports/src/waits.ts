import { hasRedaction, privateValues, recording, workingValue } from './recording.ts'
import type { Database, WaitKind, WaitOutcome, WaitState } from './index.ts'

/**
 * What a paused run waits for, written down before the run lets go of its worker.
 *
 * The row is the truth and a message on the queue is only a knock on the door: a woken box reads its row, and goes on
 * waiting when the row is still open. A wait is over once, by the update that finds it `open`, so of a deadline and an
 * answer in the same second one wins and the other learns that it came too late.
 *
 * It sits here because the engine writes waits and the services end them, and neither may import the other.
 */
export interface WaitRow {
  id: string
  runId: string
  nodeId: string
  visit: number
  kind: WaitKind
  state: WaitState
  dueAt: Date | null
  result: unknown
}

/** One per box visit, so a box that starts again after a crash finds the wait it already wrote. */
export const waitId = (runId: string, nodeId: string, visit: number) => `wait_${runId}_${nodeId}_${visit}`
/** What a wait's result is bound to when it is sealed. */
const scope = (tenantId: string, id: string) => [tenantId, id, 'result']

export async function readWait(db: Database, tenantId: string, id: string, key?: Buffer): Promise<WaitRow | undefined> {
  const [r] = await db.query('select id, run_id, node_id, visit, kind, state, due_at, result, private_result from run_waits where tenant_id = $1 and id = $2', [tenantId, id])
  return r && {
    id: r.id, runId: r.run_id, nodeId: r.node_id, visit: r.visit, kind: r.kind, state: r.state,
    dueAt: r.due_at ? new Date(r.due_at) : null,
    result: workingValue(scope(tenantId, id), r.result, r.private_result, key),
  }
}

/**
 * Writes the wait down as open, unless its box did so before. The deadline is the one of the first time: a box runs
 * from its beginning again each time the run is woken, and must not get more time by it.
 */
export async function openWait(db: Database, w: { tenantId: string; id: string; runId: string; nodeId: string; visit: number; kind: WaitKind; dueAt?: Date; forMessage?: string }): Promise<boolean> {
  const rows = await db.query(
    `insert into run_waits (tenant_id, id, run_id, node_id, visit, kind, due_at, for_message) values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (tenant_id, id) do nothing returning id`,
    [w.tenantId, w.id, w.runId, w.nodeId, w.visit, w.kind, w.dueAt?.toISOString() ?? null, w.forMessage ?? null],
  )
  return rows.length > 0
}

/**
 * Ends a wait. False when it was over already: the caller has lost, and must not act as if it had won. Whoever wins
 * wakes the run afterwards. In a transaction with other rows, take them in this order: the run, its
 * review, its wait.
 */
export async function endWait(db: Database, tenantId: string, id: string, end: WaitOutcome, key?: Buffer): Promise<boolean> {
  const safe = await recording(db, tenantId)
  const displayed = end.result === undefined ? null : safe.json(end.result)
  const sealed = displayed === null ? null : privateValues(scope(tenantId, id), end.result, displayed, key)
  const rows = await db.query(
    `update run_waits set state = $3, result = $4::jsonb, private_result = $5, ended_at = now() where tenant_id = $1 and id = $2 and state = 'open' returning id`,
    [tenantId, id, end.state, displayed, sealed],
  )
  return rows.length > 0
}

/** A run that ends while it waits has nothing left to wait for. */
export async function closeWaits(db: Database, runId: string): Promise<void> {
  await db.query(`update run_waits set state = 'closed', ended_at = now() where run_id = $1 and state = 'open'`, [runId])
}

/** Whether what the box is given can be used: a result with a value that is never stored cannot. */
export const lostResult = (w: WaitRow) => hasRedaction(w.result)
