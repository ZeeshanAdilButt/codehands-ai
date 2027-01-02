import type { Database, Statement } from './d1.ts'
import type { SpanRow } from './span.ts'

/** Everything that reads or writes traces. Each call names the project, and no query leaves it out. */

export const RANGES = { '24h': { ms: 86_400_000, buckets: 24 }, '7d': { ms: 7 * 86_400_000, buckets: 14 }, '30d': { ms: 30 * 86_400_000, buckets: 30 } } as const
export type Range = keyof typeof RANGES

export interface TraceSummary {
  id: string; name: string; status: string; startedAt: number; endedAt: number | null; latencyMs: number | null
  steps: number; failedSteps: number; tokensIn: number; tokensOut: number; costUsd: number; error: string | null
  userId: string | null; sessionId: string | null; updatedAt: number; flaggedAt: number | null; flaggedBy: string | null
}
export interface Span {
  id: string; parentId: string | null; name: string; kind: string; status: string; startedAt: number; endedAt: number | null
  provider: string | null; model: string | null; tokensIn: number | null; tokensOut: number | null; costUsd: number | null
  error: string | null; input: unknown; output: unknown; metadata: unknown
}
export interface Stats {
  traces: number; errors: number; errorRate: number | null; p95Ms: number | null; costUsd: number; tokens: number
  series: { at: number; traces: number; errorRate: number | null; p95Ms: number | null; costUsd: number }[]
}

const SUMMARY = `id, name, status, started_at startedAt, ended_at endedAt, latency_ms latencyMs, steps, failed_steps failedSteps, tokens_in tokensIn, tokens_out tokensOut,
  cost_usd costUsd, error, user_id userId, session_id sessionId, updated_at updatedAt, flagged_at flaggedAt, flagged_by flaggedBy`
/** The steps one page of a run shows. Nobody reads more, and one answer must fit in a Worker's memory. */
const MOST_STEPS = 1000

/**
 * A step is usually sent twice, when it starts and when it ends, and a sender may try again. So what comes later fills
 * in what was missing, nothing that is known is emptied, and a "running" that arrives late does not undo an end.
 */
const PUT_SPAN = `INSERT INTO spans (project_id, trace_id, id, parent_id, name, kind, status, started_at, ended_at, provider, model, tokens_in, tokens_out, cost_usd, error, input, output, metadata, user_id, session_id)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (project_id, trace_id, id) DO UPDATE SET
  parent_id = coalesce(excluded.parent_id, parent_id), name = excluded.name, kind = excluded.kind,
  status = CASE WHEN excluded.status = 'running' THEN status ELSE excluded.status END,
  started_at = excluded.started_at, ended_at = coalesce(excluded.ended_at, ended_at),
  provider = coalesce(excluded.provider, provider), model = coalesce(excluded.model, model),
  tokens_in = coalesce(excluded.tokens_in, tokens_in), tokens_out = coalesce(excluded.tokens_out, tokens_out), cost_usd = coalesce(excluded.cost_usd, cost_usd),
  error = coalesce(excluded.error, error), input = coalesce(excluded.input, input), output = coalesce(excluded.output, output), metadata = coalesce(excluded.metadata, metadata),
  user_id = coalesce(excluded.user_id, user_id), session_id = coalesce(excluded.session_id, session_id)`

/** The run takes its name, state and times from its first step without a parent. Until that one is here it is still running. */
const PUT_TRACE = `INSERT INTO traces (project_id, id, name, status, started_at, ended_at, latency_ms, steps, failed_steps, tokens_in, tokens_out, cost_usd, error, preview, user_id, session_id, updated_at)
SELECT r.project_id, r.trace_id, r.name, CASE WHEN r.parent_id IS NULL THEN r.status ELSE 'running' END,
  r.started_at, CASE WHEN r.parent_id IS NULL THEN r.ended_at END, CASE WHEN r.parent_id IS NULL THEN r.ended_at - r.started_at END,
  a.steps, a.failed, a.tin, a.tout, a.cost,
  CASE WHEN r.parent_id IS NULL AND r.status = 'error' THEN coalesce(r.error, (SELECT f.error FROM spans f WHERE f.project_id = ?1 AND f.trace_id = ?2 AND f.status = 'error' AND f.error IS NOT NULL ORDER BY f.started_at LIMIT 1)) END,
  substr(r.input, 1, 300), coalesce(r.user_id, a.person), coalesce(r.session_id, a.session), ?3
FROM (SELECT * FROM spans WHERE project_id = ?1 AND trace_id = ?2 ORDER BY parent_id IS NOT NULL, started_at, id LIMIT 1) r,
  (SELECT count(*) steps, coalesce(sum(status = 'error'), 0) failed, coalesce(sum(tokens_in), 0) tin, coalesce(sum(tokens_out), 0) tout, coalesce(sum(cost_usd), 0.0) cost, max(user_id) person, max(session_id) session
   FROM spans WHERE project_id = ?1 AND trace_id = ?2) a
WHERE true
ON CONFLICT (project_id, id) DO UPDATE SET
  name = excluded.name, status = excluded.status, started_at = excluded.started_at, ended_at = excluded.ended_at, latency_ms = excluded.latency_ms,
  steps = excluded.steps, failed_steps = excluded.failed_steps, tokens_in = excluded.tokens_in, tokens_out = excluded.tokens_out, cost_usd = excluded.cost_usd,
  error = excluded.error, preview = excluded.preview, user_id = excluded.user_id, session_id = excluded.session_id, updated_at = excluded.updated_at`

export async function putSpans(db: Database, project: string, rows: SpanRow[], now: number): Promise<void> {
  const put = db.prepare(PUT_SPAN)
  const roll = db.prepare(PUT_TRACE)
  await db.batch([
    ...rows.map((s) => put.bind(project, s.traceId, s.id, s.parentId, s.name, s.kind, s.status, s.startedAt, s.endedAt, s.provider, s.model, s.tokensIn, s.tokensOut, s.costUsd, s.error, s.input, s.output, s.metadata, s.userId, s.sessionId)),
    ...[...new Set(rows.map((s) => s.traceId))].map((id) => roll.bind(project, id, now)),
  ])
}

export interface ListQuery { range?: Range; status?: string; q?: string; flagged?: boolean; cursor?: string; limit?: number }

/** Newest first. `next` is given back as `cursor` to read on from there. */
export async function listTraces(db: Database, project: string, o: ListQuery, now: number): Promise<{ traces: TraceSummary[]; next: string | null }> {
  const where = ['project_id = ?']
  const values: (string | number)[] = [project]
  const and = (sql: string, ...v: (string | number)[]) => { where.push(sql); values.push(...v) }
  if (o.range) and('started_at >= ?', now - RANGES[o.range].ms)
  if (o.status) and('status = ?', o.status)
  if (o.flagged) and('flagged_at IS NOT NULL')
  if (o.q) {
    const like = `%${o.q.replace(/[\\%_]/g, '\\$&')}%`
    and(`(id = ? OR user_id = ? OR name LIKE ? ESCAPE '\\' OR error LIKE ? ESCAPE '\\' OR preview LIKE ? ESCAPE '\\')`, o.q, o.q, like, like, like)
  }
  const at = /^(\d{1,16})_(.+)$/s.exec(o.cursor ?? '')
  if (at) and('(started_at < ? OR (started_at = ? AND id < ?))', Number(at[1]), Number(at[1]), at[2]!)
  const limit = o.limit ?? 50
  const { results } = await db.prepare(`SELECT ${SUMMARY} FROM traces WHERE ${where.join(' AND ')} ORDER BY started_at DESC, id DESC LIMIT ?`).bind(...values, limit + 1).all<TraceSummary>()
  const traces = results.slice(0, limit)
  const last = traces.at(-1)
  return { traces, next: results.length > limit && last ? `${last.startedAt}_${last.id}` : null }
}

const parsed = (text: unknown): unknown => (typeof text === 'string' ? JSON.parse(text) : null)

export async function getTrace(db: Database, project: string, id: string): Promise<(TraceSummary & { spans: Span[] }) | null> {
  const trace = await db.prepare(`SELECT ${SUMMARY} FROM traces WHERE project_id = ? AND id = ?`).bind(project, id).first<TraceSummary>()
  if (!trace) return null
  const { results } = await db.prepare(`SELECT id, parent_id parentId, name, kind, status, started_at startedAt, ended_at endedAt, provider, model, tokens_in tokensIn, tokens_out tokensOut, cost_usd costUsd, error, input, output, metadata
    FROM spans WHERE project_id = ? AND trace_id = ? ORDER BY started_at, id LIMIT ?`).bind(project, id, MOST_STEPS).all<Span>()
  return { ...trace, spans: results.map((s) => ({ ...s, input: parsed(s.input), output: parsed(s.output), metadata: parsed(s.metadata) })) }
}

/** The time that 95 of 100 finished runs stay within, for each part of the range or for all of it (one part, 0). */
const P95 = (part: string) => `SELECT b, min(l) ms FROM (SELECT b, l, row_number() OVER (PARTITION BY b ORDER BY l) n, count(*) OVER (PARTITION BY b) c
  FROM (SELECT CAST(${part} AS INTEGER) b, latency_ms l FROM traces WHERE project_id = ?1 AND started_at >= ?2 AND started_at < ?4 AND status IN ('ok', 'error') AND latency_ms IS NOT NULL))
  WHERE n * 100 >= c * 95 GROUP BY b`

export async function stats(db: Database, project: string, range: Range, now: number): Promise<Stats> {
  const { ms, buckets } = RANGES[range]
  const width = ms / buckets
  // a run whose clock is slightly ahead of ours still counts in the last part
  const from = now - ms
  const bind = (sql: string): Statement => db.prepare(sql).bind(project, from, width, now + 1)
  const [counts, parts, whole] = await Promise.all([
    bind(`SELECT CAST((started_at - ?2) / ?3 AS INTEGER) b, count(*) n, sum(status = 'error') bad, sum(status IN ('ok', 'error')) done, sum(cost_usd) cost, sum(tokens_in + tokens_out) tokens
      FROM traces WHERE project_id = ?1 AND started_at >= ?2 AND started_at < ?4 GROUP BY 1`).all<{ b: number; n: number; bad: number; done: number; cost: number; tokens: number }>(),
    bind(P95('(started_at - ?2) / ?3')).all<{ b: number; ms: number }>(),
    bind(P95('0 * ?3')).first<{ ms: number }>(),
  ])
  const series = Array.from({ length: buckets }, (_, i) => ({ at: from + i * width, traces: 0, errorRate: null as number | null, p95Ms: null as number | null, costUsd: 0 }))
  const sum = { n: 0, bad: 0, done: 0, cost: 0, tokens: 0 }
  for (const r of counts.results) {
    const at = series[Math.min(r.b, buckets - 1)]!
    at.traces += r.n; at.costUsd += r.cost
    if (r.done) at.errorRate = r.bad / r.done
    sum.n += r.n; sum.bad += r.bad; sum.done += r.done; sum.cost += r.cost; sum.tokens += r.tokens
  }
  for (const r of parts.results) series[Math.min(r.b, buckets - 1)]!.p95Ms = r.ms
  return { traces: sum.n, errors: sum.bad, errorRate: sum.done ? sum.bad / sum.done : null, p95Ms: whole?.ms ?? null, costUsd: sum.cost, tokens: sum.tokens, series }
}

export async function setFlag(db: Database, project: string, id: string, by: string | null, now: number): Promise<boolean> {
  const done = await db.prepare('UPDATE traces SET flagged_at = ?, flagged_by = ? WHERE project_id = ? AND id = ?').bind(by ? now : null, by, project, id).run()
  return done.meta.changes > 0
}

/** Every run a person is part of, for a product that must forget somebody. */
export async function forgetUser(db: Database, project: string, user: string): Promise<number> {
  const theirs = 'SELECT trace_id FROM spans WHERE project_id = ?1 AND user_id = ?2'
  const [traces] = await db.batch([
    db.prepare(`DELETE FROM traces WHERE project_id = ?1 AND id IN (${theirs})`).bind(project, user),
    db.prepare(`DELETE FROM spans WHERE project_id = ?1 AND trace_id IN (${theirs})`).bind(project, user),
  ])
  return traces!.meta.changes
}

/** Runs that started before `before`, a part at a time. Gives back how many went. */
export async function removeOld(db: Database, before: number, atOnce = 500): Promise<number> {
  const old = 'SELECT project_id, id FROM traces WHERE started_at < ?1 ORDER BY started_at, project_id, id LIMIT ?2'
  let gone = 0
  for (let part = 0; part < 200; part++) {
    const [, traces] = await db.batch([
      db.prepare(`DELETE FROM spans WHERE (project_id, trace_id) IN (${old})`).bind(before, atOnce),
      db.prepare(`DELETE FROM traces WHERE (project_id, id) IN (${old})`).bind(before, atOnce),
    ])
    gone += traces!.meta.changes
    if (traces!.meta.changes < atOnce) break
  }
  return gone
}

// ---- projects ----

export interface Project { id: string; name: string; sample: boolean }

export async function projects(db: Database): Promise<Project[]> {
  const { results } = await db.prepare('SELECT id, name, sample FROM projects ORDER BY sample, created_at').all<{ id: string; name: string; sample: number }>()
  return results.map((p) => ({ ...p, sample: !!p.sample }))
}
export async function project(db: Database, id: string): Promise<Project | null> {
  const p = await db.prepare('SELECT id, name, sample FROM projects WHERE id = ?').bind(id).first<{ id: string; name: string; sample: number }>()
  return p && { ...p, sample: !!p.sample }
}
export async function addProject(db: Database, name: string, now: number): Promise<Project> {
  const id = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'project'}-${crypto.randomUUID().slice(0, 6)}`
  await db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)').bind(id, name, now).run()
  return { id, name, sample: false }
}
