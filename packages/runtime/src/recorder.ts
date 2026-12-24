import { errorMessage, operational, privateValues, recording, workingValue } from '@ap/ports'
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
  constructor(private db: Database, private onListenerError: (e: unknown, event: PlatformEvent) => void = e => console.warn('event listener failed', errorMessage(e)), private executionKey?: Buffer) {}

  onEvent(l: EventListener): this {
    this.listeners.push(l)
    return this
  }

  async write(event: Omit<PlatformEvent, 'ts'> & { ts?: string }): Promise<void> {
    if (!isEventType(event.type)) throw new Error(`unknown event type "${event.type}": add it to EVENT_INFO in packages/core/src/events.ts`)
    const ts = event.ts ?? new Date().toISOString()
    const safe = await recording(this.db, event.tenantId)
    const data = safe.json(event.data ?? {})
    const replayData = event.type.startsWith('call.') ? { output: event.data?.output }
      : event.type === 'review.answered' ? { answer: event.data?.answer }
      : event.type === 'wait.ended' ? { result: event.data?.result }
      : event.type === 'node.finished' ? { prompts: event.data?.prompts } : undefined
    const sealed = replayData && privateValues([event.tenantId, event.runId, event.type, event.nodeId ?? ''], replayData, safe.json(replayData), this.executionKey)
    const full: PlatformEvent = { ...event, ts, data: JSON.parse(data) }
    const stored = await this.db.transaction(async (tx) => {
      await lockRunLog(tx, event.runId)
      if (event.key) {
        const dup = await tx.query('select 1 as x from events where run_id = $1 and event_key = $2', [event.runId, event.key])
        if (dup.length) return false
      }
      await tx.query(
        `insert into events (tenant_id, run_id, seq, type, node_id, ts, data, event_key, private_data)
         select $1, $2, coalesce(max(seq), 0) + 1, $3, $4, $5, $6::jsonb, $7, $8 from events where run_id = $2`,
        [event.tenantId, event.runId, event.type, event.nodeId ?? null, ts, data, event.key ?? null, sealed ?? null],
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

export async function readEvents(db: Database, runId: string, replay?: { key?: Buffer }): Promise<(PlatformEvent & { seq: number })[]> {
  const rows = await db.query('select seq, type, node_id, ts, data, private_data, tenant_id, run_id from events where run_id = $1 order by seq', [runId])
  return rows.map((r) => ({
    seq: r.seq,
    type: r.type,
    nodeId: r.node_id ?? undefined,
    ts: new Date(r.ts).toISOString(),
    // Legacy events may predate mandatory credential filtering.
    data: replay
      ? workingValue([r.tenant_id, runId, r.type, r.node_id ?? ''], JSON.parse(operational.json(r.data ?? {})), r.private_data, replay.key)
      : r.data ?? {},
    tenantId: r.tenant_id,
    runId: r.run_id,
  }))
}
