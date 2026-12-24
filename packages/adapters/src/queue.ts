import { newId } from '@ap/core'
import type { Database, Queue, QueueMessage } from '@ap/ports'

/**
 * Run queue inside Postgres. One claim of a queue happens at a time (an advisory lock), so several workers never take
 * the same message. Needs the ROOT database handle because it looks across tenants (see docs/spikes.md for why this
 * is not pg-boss yet). Per-tenant concurrency stops one client from taking every worker. Messages that name the same `runId` never run at
 * the same time (a resume waits for the start of its run to finish), so two workers never drive one run.
 */
export class PgQueue implements Queue {
  constructor(
    private db: Database,
    private o: {
      maxPerTenant?: number
      maxAttempts?: number
      staleAfterMs?: number
      /** Called for a message that was given up because its worker kept dying (the run must be marked failed). */
      onGiveUp?: (msg: QueueMessage) => Promise<void>
      /** `onGiveUp` threw. The claim goes on: the sweep for lost runs repairs what it missed. */
      onGiveUpError?: (msg: QueueMessage, error: unknown) => void
    } = {},
  ) {}

  async enqueue(msg: { tenantId: string; queue: string; payload: unknown; runAt?: Date; dedupeKey?: string }) {
    const id = newId('msg')
    const rows = await this.db.query(
      `insert into queue_messages (id, tenant_id, queue, payload, run_at, dedupe_key, max_attempts) values ($1,$2,$3,$4::jsonb,$5,$6,$7)
       on conflict (tenant_id, queue, dedupe_key) where dedupe_key is not null do nothing returning id`,
      [id, msg.tenantId, msg.queue, JSON.stringify(msg.payload), (msg.runAt ?? new Date()).toISOString(), msg.dedupeKey ?? null, this.o.maxAttempts ?? 3],
    )
    if (rows.length) return { id, deduped: false }
    const ex = await this.db.query('select id from queue_messages where tenant_id = $1 and queue = $2 and dedupe_key = $3', [msg.tenantId, msg.queue, msg.dedupeKey])
    return { id: ex[0].id as string, deduped: true }
  }

  async claim(queue: string, opts: { workerId?: string } = {}): Promise<QueueMessage | undefined> {
    await this.reclaimStale(queue)
    // One claim of a queue at a time. Without this, two workers each see no other message as active and can take the
    // start and the resume of one run together, or go over the per-workspace limit. The lock is its own statement so
    // that the update after it reads what the worker before it committed.
    const rows = await this.db.transaction(async (tx) => {
      await tx.query('select pg_advisory_xact_lock(1, hashtext($1))', [queue])
      return tx.query(
      // The workspace with the fewest jobs in hand goes first, then the one served longest ago: a workspace with a
      // long backlog cannot keep the others waiting. Within a workspace the oldest goes first.
      `update queue_messages set status = 'active', locked_by = $2, locked_at = now(), attempts = attempts + 1
       where status = 'ready' and id = (
         select m.id
         from (select distinct tenant_id from queue_messages where queue = $1 and status = 'ready' and run_at <= now()) t
         cross join lateral (select count(*)::int as n from queue_messages a where a.tenant_id = t.tenant_id and a.queue = $1 and a.status = 'active') act
         cross join lateral (select max(h.locked_at) as at from queue_messages h where h.tenant_id = t.tenant_id and h.queue = $1) served
         cross join lateral (
           select q.id, q.run_at from queue_messages q
           where q.tenant_id = t.tenant_id and q.queue = $1 and q.status = 'ready' and q.run_at <= now()
             and not exists (select 1 from queue_messages r where r.tenant_id = q.tenant_id and r.queue = q.queue and r.status = 'active'
                             and r.payload->>'runId' is not null and r.payload->>'runId' = q.payload->>'runId')
           order by q.run_at, q.created_at limit 1) m
         where act.n < $3
         order by act.n, served.at nulls first, m.run_at
         limit 1)
       returning id, tenant_id, queue, payload, attempts`,
        [queue, opts.workerId ?? 'worker', this.o.maxPerTenant ?? 4],
      )
    })
    const r = rows[0]
    return r ? { id: r.id, tenantId: r.tenant_id, queue: r.queue, payload: r.payload, attempts: r.attempts } : undefined
  }

  // `attempts` is the number the claim came with. A worker whose message was taken back and claimed again no longer
  // matches, so it cannot finish, fail or keep alive the message another worker now holds.
  async complete(id: string, attempts?: number) {
    await this.db.query(
      `update queue_messages set status = 'done', payload = case when payload->>'type' = 'sealedResume' then payload - 'state' else payload end, locked_by = null where id = $1 and ($2::int is null or (status = 'active' and attempts = $2))`,
      [id, attempts ?? null],
    )
  }

  async release(id: string, attempts: number) {
    await this.db.query(`update queue_messages set status = 'ready', locked_by = null, attempts = attempts - 1 where id = $1 and status = 'active' and attempts = $2`, [id, attempts])
  }

  async fail(id: string, error: string, opts: { retryInMs?: number; attempts?: number } = {}) {
    const rows = await this.db.query(
      `update queue_messages set error = $2, locked_by = null,
         status = case when attempts >= max_attempts then 'failed' else 'ready' end,
         run_at = now() + ($3 || ' milliseconds')::interval where id = $1 and ($4::int is null or (status = 'active' and attempts = $4)) returning status`,
      [id, error, String(opts.retryInMs ?? 0), opts.attempts ?? null],
    )
    return { final: rows[0]?.status === 'failed' }
  }

  async touch(id: string, attempts?: number) {
    const rows = await this.db.query(`update queue_messages set locked_at = now() where id = $1 and status = 'active' and ($2::int is null or attempts = $2) returning id`, [id, attempts ?? null])
    return rows.length > 0
  }

  /**
   * A worker that died leaves its message `active`; after a while another worker may take it. A message
   * whose attempts are used up is given up instead (a message that keeps killing its worker must stop).
   * Workers that are alive keep calling `touch`, so a long run is never taken.
   */
  async reclaimStale(queue: string) {
    const stale = String(this.o.staleAfterMs ?? 5 * 60_000)
    const dead = await this.db.query(
      `update queue_messages set status = 'failed', locked_by = null, error = 'the worker was lost and the attempts are used up'
       where queue = $1 and status = 'active' and locked_at < now() - ($2 || ' milliseconds')::interval and attempts >= max_attempts
       returning id, tenant_id, queue, payload, attempts`,
      [queue, stale],
    )
    await this.db.query(
      `update queue_messages set status = 'ready', locked_by = null
       where queue = $1 and status = 'active' and locked_at < now() - ($2 || ' milliseconds')::interval`,
      [queue, stale],
    )
    for (const r of dead) {
      const msg = { id: r.id, tenantId: r.tenant_id, queue: r.queue, payload: r.payload, attempts: r.attempts }
      try {
        await this.o.onGiveUp?.(msg)
      } catch (e) {
        this.o.onGiveUpError?.(msg, e)
      }
    }
  }

  /**
   * For a process that is the only one using its database, when it starts: whatever is still active was left by a run of
   * the app that ended, so it is taken back at once, by the same rules as `reclaimStale`.
   */
  async releaseActive(queue: string) {
    await this.db.query(`update queue_messages set locked_at = 'epoch' where queue = $1 and status = 'active'`, [queue])
    await this.reclaimStale(queue)
  }

  async stats(queue: string): Promise<Record<string, number>> {
    const rows = await this.db.query('select status, count(*)::int as n from queue_messages where queue = $1 group by status', [queue])
    return Object.fromEntries(rows.map((r) => [r.status, r.n]))
  }
}
