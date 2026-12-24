import type { DatabaseRoot } from '@ap/ports'

const BATCH = 1000

/** The run a queue message is for is over, or gone. A late second delivery of such a message does nothing. */
const RUN_OVER = `not exists (select 1 from runs r where r.id = q.payload->>'runId' and r.status not in ('finished','failed','cancelled'))`
const ENDED = `not exists (select 1 from runs r where r.id = c.thread_id and r.status not in ('finished','failed','cancelled'))`

/** What is removed: rows that nothing reads any more and that otherwise grow for ever. Runs, events, box rows and the audit log stay. */
const CHORES: [name: string, table: string, alias: string, where: string][] = [
  ['messages', 'queue_messages', 'q', `((q.status = 'done' and coalesce(q.locked_at, q.created_at) < now() - interval '14 days') or (q.status = 'failed' and coalesce(q.locked_at, q.created_at) < now() - interval '30 days')) and ${RUN_OVER}`],
  ['fires', 'schedule_fires', 'f', `f.at < now() - interval '90 days'`],
  ['sessions', 'sessions', 's', `s.expires_at < now()`],
  ['resets', 'password_resets', 'p', `p.expires_at < now() - interval '30 days'`],
  ['checkpoints', 'checkpoints', 'c', ENDED],
  ['writes', 'checkpoint_writes', 'c', ENDED],
]

/** Once a day, over every workspace. In small batches, so nothing is held for long. */
export class HousekeepingService {
  constructor(private root: DatabaseRoot) {}

  async run(): Promise<Record<string, number>> {
    const removed: Record<string, number> = {}
    for (const [name, table, alias, where] of CHORES) {
      removed[name] = 0
      let n: number
      do {
        n = (await this.root.query(`delete from ${table} where ctid in (select ${alias}.ctid from ${table} ${alias} where ${where} limit ${BATCH}) returning 1 as x`)).length
        removed[name] += n
      } while (n === BATCH)
    }
    // outside any transaction. The embedded database has no vacuum of its own to count on.
    await this.root.exec('vacuum (analyze)')
    return removed
  }
}
