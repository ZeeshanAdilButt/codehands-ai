import { ConflictError, NotFoundError, newId } from '@ap/core'
import type { DatabaseRoot, MemoryReader, ToolScope } from '@ap/ports'

export type MemoryScope = 'global' | 'workflow' | 'node' | 'customer'

/** One correction or fail label a memory was learned from, and the box (`workflow/box`) it was learned for. */
export interface MemoryEvidence {
  kind: 'correction' | 'label'
  id: string
  runId: string
  box: string
}

export interface Memory {
  id: string
  scope: MemoryScope
  scopeRef: string | null
  text: string
  status: 'proposed' | 'approved' | 'rejected' | 'retired'
  uses: number
  /** Who proposed and who approved it, the run it came from, and when it applies (set when it is approved or retired). */
  proposedBy?: string | null
  approvedBy?: string | null
  sourceRunId?: string | null
  /** Set on memories proposed from corrections and fail labels; absent when a person wrote it. */
  evidence?: MemoryEvidence[] | null
  validFrom?: string | null
  validTo?: string | null
  createdAt?: string | null
}

/**
 * Rules and facts that get added to prompts. Nothing is used until a person approves it (the learning loop
 * only proposes). A memory has a scope, a start and an end, and counts how often it was used.
 * `scopeRef`: workflow name for `workflow`, `workflow/box` for `node`, customer id for `customer`.
 */
export class MemoryService {
  constructor(private root: DatabaseRoot, private o: { limit?: number } = {}) {}

  async propose(tenantId: string, m: { scope: MemoryScope; scopeRef?: string; text: string; by?: string; sourceRunId?: string; evidence?: MemoryEvidence[] }): Promise<string> {
    const id = newId('mem')
    await this.root.forTenant(tenantId).query(
      `insert into memories (id, tenant_id, scope, scope_ref, text, status, proposed_by, source_run_id, evidence) values ($1,$2,$3,$4,$5,'proposed',$6,$7,$8::jsonb)`,
      [id, tenantId, m.scope, m.scopeRef ?? null, m.text, m.by ?? null, m.sourceRunId ?? null, m.evidence ? JSON.stringify(m.evidence) : null],
    )
    return id
  }

  async setStatus(tenantId: string, id: string, status: 'approved' | 'rejected' | 'retired', by: string): Promise<void> {
    const db = this.root.forTenant(tenantId)
    // only from the status the decision is about: a screen that is out of date never undoes someone else's decision
    const from = status === 'retired' ? 'approved' : 'proposed'
    const rows = await db.query(
      `update memories set status = $2, approved_by = case when $2 = 'approved' then $3 else approved_by end,
         valid_from = case when $2 = 'approved' then now() else valid_from end, valid_to = case when $2 = 'retired' then now() else valid_to end
       where id = $1 and status = $4 returning id`,
      [id, status, by, from],
    )
    if (!rows.length) {
      const [now] = await db.query('select status from memories where id = $1', [id])
      if (!now) throw new NotFoundError(`memory ${id} not found`)
      const was = now.status === 'proposed' ? 'still waiting for approval' : `already ${now.status}`
      throw new ConflictError(`this memory is ${was}, so it was not ${status}. The list shows how it stands now.`)
    }
    await db.query(`insert into audit_log (tenant_id, actor, action, target) values ($1,$2,$3,$4)`, [tenantId, by, `memory.${status}`, id])
  }

  approve(tenantId: string, id: string, by: string) {
    return this.setStatus(tenantId, id, 'approved', by)
  }

  /**
   * Moves a memory to a wider scope: a box memory to its whole workflow (`to: 'workflow'`), or a box or workflow memory to
   * everywhere (`to: 'global'`). An approved memory goes back to proposed, because an approval is for one scope.
   * Returns false when that move does not make sense for the memory. Logged like a decision.
   */
  async widen(tenantId: string, id: string, to: 'workflow' | 'global', by: string): Promise<boolean> {
    const db = this.root.forTenant(tenantId)
    const cur = (await db.query('select scope, scope_ref from memories where id = $1', [id]))[0]
    if (!cur) throw new NotFoundError(`memory ${id} not found`)
    const ref = String(cur.scope_ref ?? '')
    let next: string | null
    if (to === 'workflow') {
      if (cur.scope !== 'node' || !ref.includes('/')) return false
      next = ref.slice(0, ref.indexOf('/'))
    } else {
      if (cur.scope !== 'node' && cur.scope !== 'workflow') return false
      next = null
    }
    await db.query(
      `update memories set scope = $2, scope_ref = $3,
         status = case when status = 'approved' then 'proposed' else status end,
         approved_by = case when status = 'approved' then null else approved_by end
       where id = $1`,
      [id, to, next],
    )
    await db.query(`insert into audit_log (tenant_id, actor, action, target) values ($1,$2,$3,$4)`, [tenantId, by, `memory.widen.${to}`, id])
    return true
  }

  async list(tenantId: string, status?: string, f: { scope?: string; q?: string } = {}): Promise<Memory[]> {
    const rows = await this.root.forTenant(tenantId).query(
      `select id, scope, scope_ref, text, status, uses, proposed_by, approved_by, source_run_id, evidence, valid_from, valid_to, created_at from memories
       where ($1::text is null or status = $1) and ($2::text is null or scope = $2) and ($3::text is null or text ilike $3 or coalesce(scope_ref,'') ilike $3)
       order by created_at desc, id`,
      [status ?? null, f.scope ?? null, f.q?.trim() ? `%${f.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null],
    )
    const day = (d: unknown) => (d ? new Date(d as string).toISOString() : null)
    return rows.map((r) => ({ id: r.id, scope: r.scope, scopeRef: r.scope_ref, text: r.text, status: r.status, uses: r.uses, proposedBy: r.proposed_by, approvedBy: r.approved_by, sourceRunId: r.source_run_id, evidence: r.evidence, validFrom: day(r.valid_from), validTo: day(r.valid_to), createdAt: day(r.created_at) }))
  }

  /** What a tool sees: approved, current memories that apply to the asking box, best word match first. */
  reader(scope: ToolScope): MemoryReader {
    return { search: (query, opts) => this.search(scope, query, opts?.limit ?? 5) }
  }

  async search(scope: ToolScope, query: string, limit = 5): Promise<{ id: string; text: string; scope: string; score: number }[]> {
    const words = [...new Set(query.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])]
    if (!words.length) return []
    const rows = await this.root.forTenant(scope.tenantId).query(
      `select id, text, scope, (select count(*) from unnest($5::text[]) w where position(w in lower(text)) > 0)::int as score
       from memories
       where status = 'approved' and (valid_to is null or valid_to > now()) and valid_from <= now() and (
         scope = 'global' or (scope = 'workflow' and scope_ref = $1) or (scope = 'node' and scope_ref = $2) or (scope = 'customer' and scope_ref = $3))
         and exists (select 1 from unnest($5::text[]) w where position(w in lower(text)) > 0)
       order by score desc, created_at limit $4`,
      [scope.workflow, `${scope.workflow}/${scope.nodeId}`, scope.customer ?? null, limit, words],
    )
    return rows.map((r) => ({ id: r.id, text: r.text, scope: r.scope, score: r.score }))
  }

  /** Approved, current memories that apply here, up to the limit on the Memory screen. Counts a use for each. */
  async forPrompt(tenantId: string, w: { workflow?: string; nodeId?: string; customer?: string }): Promise<Memory[]> {
    const found = await this.applying(tenantId, w)
    if (found.length) await this.root.forTenant(tenantId).query('update memories set uses = uses + 1 where id = any($1::text[])', [found.map((m) => m.id)])
    return found.map((m) => ({ ...m, uses: m.uses + 1 }))
  }

  /** The same memories, only looked at: no use is counted. */
  async applying(tenantId: string, w: { workflow?: string; nodeId?: string; customer?: string }): Promise<Memory[]> {
    const rows = await this.root.forTenant(tenantId).query(
      `select id, scope, scope_ref, text, status, uses from memories
       where status = 'approved' and (valid_to is null or valid_to > now()) and valid_from <= now() and (
         scope = 'global'
         or (scope = 'workflow' and scope_ref = $1)
         or (scope = 'node' and scope_ref = $2)
         or (scope = 'customer' and scope_ref = $3))
       order by uses desc, created_at limit $4`,
      [w.workflow ?? null, w.workflow && w.nodeId ? `${w.workflow}/${w.nodeId}` : null, w.customer ?? null, this.o.limit ?? 5],
    )
    return rows.map((r) => ({ id: r.id, scope: r.scope, scopeRef: r.scope_ref, text: r.text, status: r.status, uses: r.uses }))
  }
}