import type { Clock, DatabaseRoot } from '@ap/ports'
import { labelFromReview } from './judges.ts'
import { iso } from './util.ts'

export interface FailureCluster {
  /** `failed` (the run failed) or `corrected` (it finished but a person changed or rejected something). */
  kind: 'failed' | 'corrected'
  cause: string
  nodeId: string | null
  count: number
  share: number
  firstSeen: string
  lastSeen: string
  features: Record<string, { value: string; count: number }[]>
  exampleRuns: string[]
}

/** Codes that only say "a box failed"; the message says why, so the message is what groups. */
const GENERIC_CODES = new Set(['box_failed', 'worker_gave_up'])

/** Strips the parts of an error that change every time (numbers, ids, quoted values) so equal causes group together. */
export function errorSignature(error: string | null | undefined, code?: string | null): string {
  if (code && !GENERIC_CODES.has(code)) return code
  const e = (error ?? 'unknown error').toLowerCase()
    .replace(/^box "[^"]*" failed after \d+ tr(y|ies):\s*/, '')
    .replace(/https?:\/\/\S+/g, 'URL')
    .replace(/\b[a-z]{2,6}_[a-f0-9]{6,}\b/g, 'ID')
    .replace(/\b[0-9a-f]{8,}\b/g, 'ID')
    .replace(/"[^"]{0,60}"/g, '"X"')
    .replace(/\d+(\.\d+)?/g, 'N')
    .replace(/\s+/g, ' ')
    .trim()
  return e.slice(0, 90)
}

export function changeType(answer: { decision?: string; changes?: Record<string, unknown> } | null): string {
  if (!answer) return 'unknown'
  const keys = Object.keys(answer.changes ?? {}).sort()
  if (keys.length) return `edited ${keys.join(', ')}`
  return `decision ${String(answer.decision ?? 'unknown').toLowerCase()}`
}

const MAX_DAYS = 90
/** The newest problem runs that are looked at. */
const NEWEST = 2000

function sizeBucket(n: number): string {
  return n < 1_000 ? 'small input' : n < 20_000 ? 'medium input' : 'large input'
}

function inputFeatures(r: Record<string, any>): Record<string, string> {
  const f: Record<string, string> = {}
  f.customer = r.customer ?? '(none)'
  f.trigger = r.trigger_kind ?? '(none)'
  f.size = r.input_size === null || r.input_size === undefined ? 'no input kept' : sizeBucket(r.input_size)
  const att = r.attachments
  if (Array.isArray(att)) f.attachments = att.length === 0 ? 'no attachments' : att.length === 1 ? 'one attachment' : 'several attachments'
  return f
}

/**
 * Failure clustering: failed runs and corrected runs grouped by cause, worst (largest) first. A cause is the error type
 * (or the review change type for a corrected run) together with the box where it happened. Each cluster lists the input
 * features that are common in it and a few example runs to open.
 */
export class ClusterService {
  constructor(private root: DatabaseRoot, private clock: Clock = { now: () => new Date() }) {}

  async clusters(tenantId: string, q: { workflow: string; days?: number; from?: Date; to?: Date; examples?: number; limit?: number }): Promise<{ window: { from: string; to: string }; runs: number; problemRuns: number; clusters: FailureCluster[] }> {
    const db = this.root.forTenant(tenantId)
    const to = q.to ?? this.clock.now()
    const days = Number.isFinite(q.days) ? Math.min(Math.max(q.days!, 1), MAX_DAYS) : 14
    const from = q.from ?? new Date(to.getTime() - days * 86400_000)
    const base = [q.workflow, from.toISOString(), to.toISOString()]
    const total = (await db.query(`select count(*)::int as n from runs where workflow = $1 and mode = 'live' and created_at >= $2 and created_at <= $3 and status in ('finished','failed')`, base))[0].n as number

    const failed = await db.query(
      `select r.id, r.error, r.customer, r.trigger_kind, octet_length(r.input::text) as input_size, r.input->'attachments' as attachments, r.created_at,
              (select e.data->>'code' from events e where e.run_id = r.id and e.type = 'run.failed' order by e.seq desc limit 1) as code,
              coalesce((select n.node_id from node_runs n where n.run_id = r.id and n.status <> 'ok' order by n.started_at desc, n.visit desc limit 1),
                       (select e.node_id from events e where e.run_id = r.id and e.type = 'node.failed' order by e.seq desc limit 1)) as node
       from runs r where r.workflow = $1 and r.mode = 'live' and r.status = 'failed' and r.created_at >= $2 and r.created_at <= $3 order by r.created_at desc limit ${NEWEST}`, base)
    const corrected = await db.query(
      `select r.id, r.customer, r.trigger_kind, octet_length(r.input::text) as input_size, r.input->'attachments' as attachments, r.created_at, v.node_id, v.answer
       from runs r join reviews v on v.run_id = r.id and v.status = 'answered'
       where r.workflow = $1 and r.mode = 'live' and r.created_at >= $2 and r.created_at <= $3 order by r.created_at desc limit ${NEWEST}`, base)

    type Item = { runId: string; kind: 'failed' | 'corrected'; cause: string; nodeId: string | null; at: Date; features: Record<string, string> }
    const items: Item[] = []
    for (const r of failed) items.push({ runId: r.id, kind: 'failed', cause: errorSignature(r.error, r.code), nodeId: r.node ?? null, at: new Date(r.created_at), features: inputFeatures(r) })
    for (const r of corrected) {
      if (labelFromReview(r.answer) !== 'fail') continue
      items.push({ runId: r.id, kind: 'corrected', cause: changeType(r.answer), nodeId: r.node_id ?? null, at: new Date(r.created_at), features: inputFeatures(r) })
    }

    const groups = new Map<string, Item[]>()
    for (const it of items) {
      const key = `${it.kind}|${it.cause}|${it.nodeId ?? ''}`
      groups.set(key, [...(groups.get(key) ?? []), it])
    }
    const problemRuns = new Set(items.map((i) => i.runId)).size
    const out: FailureCluster[] = [...groups.values()].map((g) => {
      const feats: Record<string, Map<string, number>> = {}
      for (const it of g) for (const [k, v] of Object.entries(it.features)) {
        const m = (feats[k] ??= new Map())
        m.set(v, (m.get(v) ?? 0) + 1)
      }
      const times = g.map((i) => i.at.getTime())
      return {
        kind: g[0].kind, cause: g[0].cause, nodeId: g[0].nodeId, count: g.length, share: total ? g.length / total : 0,
        firstSeen: new Date(Math.min(...times)).toISOString(), lastSeen: new Date(Math.max(...times)).toISOString(),
        features: Object.fromEntries(Object.entries(feats).map(([k, m]) => [k, [...m.entries()].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)).slice(0, 3)])),
        exampleRuns: [...g].sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, q.examples ?? 3).map((i) => i.runId),
      }
    })
    out.sort((a, b) => b.count - a.count || (a.kind === 'failed' ? -1 : 1) - (b.kind === 'failed' ? -1 : 1) || b.lastSeen.localeCompare(a.lastSeen) || a.cause.localeCompare(b.cause))
    return { window: { from: iso(from)!, to: iso(to)! }, runs: total, problemRuns, clusters: out.slice(0, q.limit ?? 50) }
  }
}
