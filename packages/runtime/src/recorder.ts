import type { Database, EventSink } from '@ap/ports'
import { isEventType, type PlatformEvent } from '@ap/core'

export type EventListener = (e: PlatformEvent) => Promise<void>

/**
 * Writes the append-only event log. Everything the screens show is a view over these rows.
 * An event with a `key` is stored once, however many times it is written (resume safety).
 */
export class Recorder implements EventSink {
  private listeners: EventListener[] = []
  /** `onListenerError` hears about a listener that failed. The event is already stored, so a failing view (rollups) never fails the run. */
  constructor(private db: Database, private onListenerError: (e: unknown, event: PlatformEvent) => void = (e) => console.warn('event listener failed:', (e as Error)?.message ?? e)) {}

  onEvent(l: EventListener): this {
    this.listeners.push(l)
    return this
  }

  async write(event: Omit<PlatformEvent, 'ts'> & { ts?: string }): Promise<void> {
    if (!isEventType(event.type)) throw new Error(`unknown event type "${event.type}": add it to EVENT_INFO in packages/core/src/events.ts`)
    const ts = event.ts ?? new Date().toISOString()
    const full: PlatformEvent = { ...event, ts, data: event.data ?? {} }
    const stored = await this.db.transaction(async (tx) => {
      await lockRunLog(tx, event.runId)
      if (event.key) {
        const dup = await tx.query('select 1 as x from events where run_id = $1 and event_key = $2', [event.runId, event.key])
        if (dup.length) return false
      }
      await tx.query(
        `insert into events (tenant_id, run_id, seq, type, node_id, ts, data, event_key)
         select $1, $2, coalesce(max(seq), 0) + 1, $3, $4, $5, $6::jsonb, $7 from events where run_id = $2`,
        [event.tenantId, event.runId, event.type, event.nodeId ?? null, ts, JSON.stringify(full.data), event.key ?? null],
      )
      return true
    })
    if (!stored) return
    for (const l of this.listeners) {
      try {
        await l(full)
      } catch (e) {
        this.onListenerError(e, full)
      }
    }
  }
}

/**
 * Held until the transaction ends. Every writer of a run's log takes it before reading the last sequence number, so
 * two processes never pick the same one. It must be its own statement, before the one that reads.
 */
export async function lockRunLog(tx: Database, runId: string): Promise<void> {
  await tx.query('select pg_advisory_xact_lock(2, hashtext($1))', [runId])
}

export async function readEvents(db: Database, runId: string): Promise<(PlatformEvent & { seq: number })[]> {
  const rows = await db.query('select seq, type, node_id, ts, data, tenant_id, run_id from events where run_id = $1 order by seq', [runId])
  return rows.map((r) => ({
    seq: r.seq,
    type: r.type,
    nodeId: r.node_id ?? undefined,
    ts: new Date(r.ts).toISOString(),
    data: r.data ?? {},
    tenantId: r.tenant_id,
    runId: r.run_id,
  }))
}
