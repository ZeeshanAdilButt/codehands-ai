import { endCallerWait, hasRedaction, type DatabaseRoot, type HumanAnswer, type Queue, type RunProcessor } from '@ap/ports'
import { RUN_QUEUE, wakeUp, type RunJob, type RunsService } from './runs.ts'

export interface SweepOptions {
  /** How long a run must have been without a queue message before it counts as lost. */
  olderThanMs?: number
  /** A run lost for longer than this is not started by itself any more: it is marked failed for a person to look at. */
  tooOldMs?: number
  /** A replay with no event for this long was stopped with the process that ran it. */
  replayIdleMs?: number
}

const PER_PASS = 200
const SWEEP_TRIES = 3
const interval = (n: string) => `(${n} || ' milliseconds')::interval`

/** Status `ready` or `active`: somebody still has to work on the run. */
const HAS_MESSAGE = `exists (select 1 from queue_messages q where q.tenant_id = r.tenant_id and q.queue = $2 and q.status in ('ready','active') and q.payload->>'runId' = r.id)`

/**
 * Repairs runs that a stop between two writes left with nothing to move them: created but never queued, answered but
 * never resumed, waited long enough but never woken, or given up by the queue but not marked. Queuing a run twice is harmless: messages of one run never
 * run together, a finished run returns at once and a resume names its review.
 */
export class RecoveryService {
  constructor(private root: DatabaseRoot, private queue: Queue, private engine: Pick<RunProcessor, 'markFailed'>, private runs?: Pick<RunsService, 'cancel'>, private executionKey?: Buffer) {}

  async sweep(tenantId: string, o: SweepOptions = {}): Promise<{ requeued: number; failed: number }> {
    const older = String(o.olderThanMs ?? 10 * 60_000)
    const tooOld = String(o.tooOldMs ?? 7 * 24 * 3_600_000)
    const done = { requeued: 0, failed: 0 }

    const unqueued = await this.root.query<{ id: string; stale: boolean }>(
      // a run that waited for a month is not a month late: its age counts from its last wait
      `select r.id, greatest(r.created_at, (select max(w.ended_at) from run_waits w where w.tenant_id = r.tenant_id and w.run_id = r.id)) < now() - ${interval('$5')} as stale from runs r
       where r.tenant_id = $1 and r.status in ('queued','running') and r.mode <> 'replay' and r.created_at <= now() - ${interval('$3')}
         and not ${HAS_MESSAGE} order by r.created_at limit $4`,
      [tenantId, RUN_QUEUE, older, PER_PASS, tooOld],
    )
    for (const r of unqueued) await this.repair(tenantId, r, { type: 'start', runId: r.id }, done)

    const answered = await this.root.query<{ id: string; stale: boolean; review_id: string; answer: HumanAnswer; pending_answer: string | null }>(
      `select r.id, v.answered_at < now() - ${interval('$5')} as stale, v.id as review_id, v.answer, v.pending_answer from runs r
       join lateral (select id, answer, pending_answer, answered_at from reviews where run_id = r.id and status = 'answered' order by answered_at desc limit 1) v on true
       where r.tenant_id = $1 and r.status = 'waiting' and (r.waiting_on is null or r.waiting_on = v.id) and v.answered_at <= now() - ${interval('$3')} and v.answer is not null
         and not exists (select 1 from reviews a where a.run_id = r.id and a.status = 'asked')
         and not ${HAS_MESSAGE} order by v.answered_at limit $4`,
      [tenantId, RUN_QUEUE, older, PER_PASS, tooOld],
    )
    for (const r of answered) {
      // the answer on the row shows markers for what is hidden; the real one is sealed next to it
      if (r.pending_answer) await this.repair(tenantId, r, { type: 'sealedResume', runId: r.id, state: r.pending_answer, reviewId: r.review_id }, done)
      else if (!hasRedaction(r.answer)) await this.repair(tenantId, r, { type: 'resume', runId: r.id, answer: r.answer, reviewId: r.review_id }, done)
      else {
        await this.engine.markFailed(tenantId, r.id, 'the answer to its review was lost, and its hidden values are no longer stored')
        done.failed++
      }
    }

    // a wait that is over and a run that nobody woke. One that waits for something still open is left alone, however long
    const waited = await this.root.query<{ id: string; stale: boolean; wait_id: string }>(
      `select r.id, w.ended_at < now() - ${interval('$5')} as stale, w.id as wait_id from runs r
       join run_waits w on w.tenant_id = r.tenant_id and w.id = r.waiting_on
       where r.tenant_id = $1 and r.status = 'waiting' and (w.kind <> 'person' and w.state = 'answered' or w.state = 'expired') and w.ended_at <= now() - ${interval('$3')}
         and not ${HAS_MESSAGE} order by w.ended_at limit $4`,
      [tenantId, RUN_QUEUE, older, PER_PASS, tooOld],
    )
    for (const r of waited) await this.repair(tenantId, r, { type: 'wake', runId: r.id, waitId: r.wait_id }, done)

    // runs that belong together: one is over, and the other was not told
    const db = this.root.forTenant(tenantId)
    const untold = await db.query<{ id: string }>(
      `select r.id from runs r join run_waits w on w.tenant_id = r.tenant_id and w.id = r.caller_wait_id
       where r.tenant_id = $1 and w.state = 'open' and r.status in ('finished','failed','cancelled') and r.finished_at <= now() - ${interval('$2')} limit $3`,
      [tenantId, older, PER_PASS],
    )
    for (const r of untold) {
      const caller = await endCallerWait(db, tenantId, r.id, this.executionKey)
      if (!caller) continue
      await this.queue.enqueue(wakeUp(tenantId, caller.runId, caller.waitId))
      done.requeued++
    }
    const orphans = await db.query<{ id: string }>(
      `select r.id from runs r join runs c on c.tenant_id = r.tenant_id and c.id = r.caller_run_id
       where r.tenant_id = $1 and r.caller_wait_id is not null and r.status in ('queued','running','waiting') and c.status in ('failed','cancelled') limit $2`,
      [tenantId, PER_PASS],
    )
    for (const r of orphans) await this.runs?.cancel(tenantId, r.id)

    // replays run inside the process that asked for them, not through the queue
    const replays = await this.root.query<{ id: string }>(
      `select r.id from runs r where r.tenant_id = $1 and r.mode = 'replay' and r.status in ('queued','running','waiting')
         and r.created_at < now() - ${interval('$2')} and not exists (select 1 from events e where e.run_id = r.id and e.ts > now() - ${interval('$2')}) limit $3`,
      [tenantId, String(o.replayIdleMs ?? 3_600_000), PER_PASS],
    )
    for (const r of replays) {
      await this.engine.markFailed(tenantId, r.id, 'the process that ran this replay stopped')
      done.failed++
    }
    return done
  }

  private async repair(tenantId: string, run: { id: string; stale: boolean }, job: RunJob, done: { requeued: number; failed: number }) {
    const about = job.type === 'start' ? null : job.type === 'wake' ? job.waitId : job.reviewId!
    const [seen] = await this.root.query<{ given_up: number; swept: number }>(
      `select count(*) filter (where status = 'failed' and attempts >= max_attempts)::int as given_up,
              count(*) filter (where dedupe_key like 'sweep:%')::int as swept
       from queue_messages where tenant_id = $1 and queue = $2 and payload->>'runId' = $3 and ($4::text is null or coalesce(payload->>'reviewId', payload->>'waitId') = $4)`,
      [tenantId, RUN_QUEUE, run.id, about],
    )
    const why = seen.given_up || seen.swept >= SWEEP_TRIES ? 'worker gave up: the attempts for this run are used up' : run.stale ? 'this run was lost and is now too old to start by itself' : undefined
    if (why) {
      await this.engine.markFailed(tenantId, run.id, why)
      done.failed++
      return
    }
    // the hour in the key: the `start:` and `resume:` keys are still on the old rows, and would swallow a new message
    const r = await this.queue.enqueue({ tenantId, queue: RUN_QUEUE, payload: job, dedupeKey: `sweep:${run.id}:${Math.floor(Date.now() / 3_600_000)}` })
    if (!r.deduped) done.requeued++
  }
}
