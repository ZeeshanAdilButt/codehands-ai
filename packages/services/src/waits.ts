import { endWait, type Clock, type Database, type DatabaseRoot, type Queue } from '@ap/ports'
import { RUN_QUEUE, type RunJob } from './runs.ts'

/** Deadlines ended in one pass for one workspace. The rest is for the next pass, a few seconds later. */
const PER_PASS = 100

/** The message that wakes the run of a wait that is over. One per wait, however often it is asked for. */
export const wakeUp = (tenantId: string, runId: string, waitId: string) =>
  ({ tenantId, queue: RUN_QUEUE, payload: { type: 'wake', runId, waitId } satisfies RunJob, dedupeKey: `resume:${waitId}` })

/**
 * What happens by the clock to a run that waits: ends the waits whose time is up, and for a person's review first sends a
 * reminder, then asks once more with somebody else named. Nothing sleeps for them: a wait of 30 days is a row with a date.
 * A stop between the two writes leaves a wait that is over and a run nobody woke, which the sweep for lost runs picks up.
 */
export class WaitsService {
  constructor(private root: DatabaseRoot, private queue: Queue, private clock: Clock = { now: () => new Date() }) {}

  async expire(tenantId: string): Promise<{ ended: number }> {
    await this.remind(tenantId)
    const db = this.root.forTenant(tenantId)
    const now = this.clock.now().toISOString()
    const due = await db.query<{ id: string; run_id: string; kind: string }>(
      `select id, run_id, kind from run_waits where tenant_id = $1 and state = 'open' and due_at <= $2 order by due_at limit ${PER_PASS}`,
      [tenantId, now],
    )
    let ended = 0
    for (const w of due) {
      // an answer that came in this moment has won: then there is no row to change, and its own wake-up is on the way
      if (w.kind === 'person') {
        if (!(await this.reviewIsOver(db, tenantId, w.id))) continue
      } else if (!(await db.query(`update run_waits set state = 'expired', ended_at = now() where tenant_id = $1 and id = $2 and state = 'open' and due_at <= $3 returning id`, [tenantId, w.id, now])).length) continue
      await this.queue.enqueue(wakeUp(tenantId, w.run_id, w.id))
      ended++
    }
    return { ended }
  }

  /**
   * Lets the time of what a run waits for pass now (for practice, with stand-in systems only: see `practice.ts`). False when
   * the run waits for nothing that ends by itself. A review keeps the length of its time, which may be given once more.
   */
  async passTime(tenantId: string, runId: string): Promise<boolean> {
    const now = this.clock.now().toISOString()
    const done = await this.root.forTenant(tenantId).transaction(async (tx) => {
      const [run] = await tx.query(`select waiting_on from runs where id = $1 and status = 'waiting' for update`, [runId])
      if (!run?.waiting_on) return false
      await tx.query(`update reviews set asked_at = asked_at - (due_at - $2::timestamptz), due_at = $2::timestamptz where id = $1 and status = 'asked' and due_at > $2::timestamptz`, [run.waiting_on, now])
      return (await tx.query(`update run_waits set due_at = least(due_at, $3::timestamptz) where tenant_id = $1 and id = $2 and state = 'open' and due_at is not null returning id`, [tenantId, run.waiting_on, now])).length > 0
    })
    if (done) await this.expire(tenantId)
    return done
  }

  /** Half of the time is over: the stamp is set in the update that picks the row, so one reminder is sent however many timers run. */
  private async remind(tenantId: string): Promise<void> {
    const now = this.clock.now().toISOString()
    await this.root.forTenant(tenantId).query(
      `update reviews set reminded_at = $2 where reminded_at is null and status = 'asked' and id in
         (select id from reviews where tenant_id = $1 and status = 'asked' and remind_at <= $2 and reminded_at is null order by remind_at limit ${PER_PASS})`,
      [tenantId, now],
    )
  }

  /**
   * The time of a review is up. With somebody named to ask as well it is asked once more, with the same time again; the
   * people asked first can still answer. After that, or without a name, nobody can answer any more. True when it ended.
   */
  private async reviewIsOver(db: Database, tenantId: string, id: string): Promise<boolean> {
    const now = this.clock.now()
    return db.transaction(async (tx) => {
      const [again] = await tx.query(
        `update reviews set escalated_at = $2::timestamptz, due_at = $2::timestamptz + (due_at - asked_at)
         where id = $1 and status = 'asked' and escalate_to is not null and escalated_at is null and due_at <= $2::timestamptz returning due_at`,
        [id, now.toISOString()],
      )
      if (again) {
        await tx.query(`update run_waits set due_at = $3 where tenant_id = $1 and id = $2 and state = 'open'`, [tenantId, id, new Date(again.due_at).toISOString()])
        return false
      }
      const over = await tx.query(`update reviews set status = 'expired' where id = $1 and status = 'asked' and due_at <= $2 returning id`, [id, now.toISOString()])
      return over.length > 0 && endWait(tx, tenantId, id, { state: 'expired' })
    })
  }
}
