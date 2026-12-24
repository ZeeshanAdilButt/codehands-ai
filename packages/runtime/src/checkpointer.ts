import { openState, sealState } from '@ap/ports'
import { MemorySaver } from '@langchain/langgraph'
import type { Database } from '@ap/ports'

const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64')
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'))

/**
 * LangGraph checkpointer that stores every checkpoint and pending write in our own Postgres tables
 * (through the Database port, so it works on PGlite and on real Postgres).
 *
 * Only the newest checkpoint and its parent are kept: a run goes on from those, and a full copy of its state per step
 * would grow with the square of a for-each's items. The engine deletes the rest of a run's when it ends.
 *
 * It extends MemorySaver: a thread is loaded from the database the first time it is touched, all
 * reads are served from memory, and every write is written through. Create one per run attempt;
 * a worker that restarts builds a new one and reads the same rows back.
 */
export class DbCheckpointSaver extends MemorySaver {
  private loaded = new Set<string>()

  constructor(
    private db: Database,
    private tenantId: string,
    private executionKey?: Buffer,
    /** Aborted when this pass no longer holds the run: nothing more is saved for it. */
    private signal?: AbortSignal,
  ) {
    super()
  }

  private async hydrate(threadId: string | undefined): Promise<void> {
    if (!threadId || this.loaded.has(threadId)) return
    this.loaded.add(threadId)
    const cps = await this.db.query(
      'select ns, checkpoint_id, parent_id, checkpoint, metadata from checkpoints where thread_id = $1',
      [threadId],
    )
    const st = (this as any).storage as Record<string, Record<string, Record<string, unknown>>>
    for (const r of cps) {
      st[threadId] ??= Object.create(null)
      st[threadId][r.ns] ??= Object.create(null)
      st[threadId][r.ns][r.checkpoint_id] = [unb64(openState([this.tenantId, threadId, r.ns, r.checkpoint_id, 'cp'], r.checkpoint, this.executionKey)), unb64(openState([this.tenantId, threadId, r.ns, r.checkpoint_id, 'md'], r.metadata, this.executionKey)), r.parent_id ?? undefined]
    }
    const ws = await this.db.query(
      'select ns, checkpoint_id, task_id, idx, channel, value from checkpoint_writes where thread_id = $1',
      [threadId],
    )
    const wr = (this as any).writes as Record<string, Record<string, unknown>>
    for (const r of ws) {
      const key = JSON.stringify([threadId, r.ns, r.checkpoint_id])
      wr[key] ??= Object.create(null)
      wr[key][`${r.task_id},${r.idx}`] = [r.task_id, r.channel, unb64(openState([this.tenantId, threadId, r.ns, r.checkpoint_id, r.task_id, String(r.idx)], r.value ?? '', this.executionKey)), '']
    }
  }

  override async getTuple(config: any) {
    await this.hydrate(config.configurable?.thread_id)
    return super.getTuple(config)
  }

  override async *list(config: any, options?: any) {
    await this.hydrate(config.configurable?.thread_id)
    yield* super.list(config, options)
  }

  override async put(config: any, checkpoint: any, metadata: any) {
    const threadId = config.configurable?.thread_id
    await this.hydrate(threadId)
    this.signal?.throwIfAborted()
    const out = await super.put(config, checkpoint, metadata)
    const ns = config.configurable?.checkpoint_ns ?? ''
    const st = (this as any).storage as Record<string, Record<string, Record<string, any>>>
    const [cp, md, parent] = st[threadId][ns][checkpoint.id]
    await this.db.query(
      `insert into checkpoints (tenant_id, thread_id, ns, checkpoint_id, parent_id, type, checkpoint, metadata)
       values ($1,$2,$3,$4,$5,'json',$6,$7)
       on conflict (thread_id, ns, checkpoint_id) do update set checkpoint = excluded.checkpoint, metadata = excluded.metadata`,
      [this.tenantId, threadId, ns, checkpoint.id, parent ?? null, sealState([this.tenantId, threadId, ns, checkpoint.id, 'cp'], b64(cp), this.executionKey), sealState([this.tenantId, threadId, ns, checkpoint.id, 'md'], b64(md), this.executionKey)],
    )
    if (parent) await this.dropBefore(threadId, ns, parent)
    return out
  }

  override async putWrites(config: any, writes: any[], taskId: string, taskPath?: string) {
    const threadId = config.configurable?.thread_id
    await this.hydrate(threadId)
    this.signal?.throwIfAborted()
    await super.putWrites(config, writes, taskId, taskPath)
    const ns = config.configurable?.checkpoint_ns ?? ''
    const cpId = config.configurable?.checkpoint_id
    const key = JSON.stringify([threadId, ns, cpId])
    const wr = (this as any).writes as Record<string, Record<string, any[]>>
    for (const [innerKey, rec] of Object.entries(wr[key] ?? {})) {
      if (rec[0] !== taskId) continue
      const idx = Number(innerKey.slice(innerKey.lastIndexOf(',') + 1))
      await this.db.query(
        `insert into checkpoint_writes (tenant_id, thread_id, ns, checkpoint_id, task_id, idx, channel, type, value)
         values ($1,$2,$3,$4,$5,$6,$7,'json',$8) on conflict do nothing`,
        [this.tenantId, threadId, ns, cpId, taskId, idx, rec[1], sealState([this.tenantId, threadId, ns, cpId, taskId, String(idx)], b64(rec[2]), this.executionKey)],
      )
    }
  }

  /** Ids are ordered by time. */
  private async dropBefore(threadId: string, ns: string, checkpointId: string) {
    const st = (this as any).storage as Record<string, Record<string, Record<string, unknown>>>
    for (const id of Object.keys(st[threadId]?.[ns] ?? {})) if (id < checkpointId) delete st[threadId][ns][id]
    const wr = (this as any).writes as Record<string, unknown>
    for (const key of Object.keys(wr)) {
      const [thread, at, id] = JSON.parse(key)
      if (thread === threadId && at === ns && id < checkpointId) delete wr[key]
    }
    for (const table of ['checkpoint_writes', 'checkpoints']) await this.db.query(`delete from ${table} where thread_id = $1 and ns = $2 and checkpoint_id < $3`, [threadId, ns, checkpointId])
  }

  override async deleteThread(threadId: string) {
    await super.deleteThread(threadId)
    await this.db.query('delete from checkpoint_writes where thread_id = $1', [threadId])
    await this.db.query('delete from checkpoints where thread_id = $1', [threadId])
  }
}
