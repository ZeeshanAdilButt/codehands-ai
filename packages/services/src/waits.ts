import type { Clock, DatabaseRoot, Queue } from '@ap/ports'
import { RUN_QUEUE, type RunJob } from './runs.ts'

/** Deadlines ended in one pass for one workspace. The rest is for the next pass, a few seconds later. */
const PER_PASS = 100

/** The message that wakes the run of a wait that is over. One per wait, however often it is asked for. */
export const wakeUp = (tenantId: string, runId: string, waitId: string) =>
  ({ tenantId, queue: RUN_QUEUE, payload: { type: 'wake', runId, waitId } satisfies RunJob, dedupeKey: `resume:${waitId}` })

/**
 * Ends the waits whose time is up. Nothing sleeps for them: a wait of 30 days is a row with a date. A stop between the
 * two writes leaves a wait that is over and a run nobody woke, which the sweep for lost runs picks up.
 */
export class WaitsService {
  constructor(private root: DatabaseRoot, private queue: Queue, private clock: Clock = { now: () => new Date() }) {}

  async expire(tenantId: string): Promise<{ ended: number }> {
    const db = this.root.forTenant(tenantId)
    const now = this.clock.now().toISOString()
    const due = await db.query<{ id: string; run_id: string }>(
      `select id, run_id from run_waits where tenant_id = $1 and state = 'open' and kind <> 'person' and due_at <= $2 order by due_at limit ${PER_PASS}`,
      [tenantId, now],
    )
    let ended = 0
    for (const w of due) {
      // an answer that came in this moment has won: then there is no row to change, and its own wake-up is on the way
      const won = await db.query(`update run_waits set state = 'expired', ended_at = now() where tenant_id = $1 and id = $2 and state = 'open' and due_at <= $3 returning id`, [tenantId, w.id, now])
      if (!won.length) continue
      await this.queue.enqueue(wakeUp(tenantId, w.run_id, w.id))
      ended++
    }
    return { ended }
  }
}
