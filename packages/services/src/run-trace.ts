import { buildTrace, countSpans, cutTrace, traceChildren, traceGraph, traceTotals, type Span, type TraceEvent, type TraceInput, type TraceTotals, type WorkflowIR } from '@ap/core'
import type { Database } from '@ap/ports'
import { reviewTerms, votesFor } from './review-votes.ts'

const iso = (d: unknown) => (d ? new Date(d as any).toISOString() : null)
/** Spans in one answer when nobody asks for another number, and the most that can be asked for. */
export const TRACE_SPANS = 1500
export const TRACE_SPANS_MAX = 5000
/** Calls and notes read for one trace, the newest. The boxes of a run are always all read. */
const TRACE_CALLS = 20_000
const BOX_EVENTS = ['node.started', 'node.finished', 'node.failed', 'node.retried', 'node.retry_scheduled', 'review.answered', 'review.expired', 'wait.ended']

type Row = Record<string, any>
const number = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined)
const given = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as T

/** The events of a run with only what the tree needs: the inputs and outputs inside them never leave the database. */
async function lightEvents(db: Database, runId: string): Promise<{ events: TraceEvent[]; leftOut: number }> {
  const columns = `e.seq, e.type, e.node_id, e.ts, d.visit, d.attempt, d.ms, d."costUsd" as cost, d."tokensIn" as tokens_in, d."tokensOut" as tokens_out, d.name, d.error, d.replayed, d.count, d.parallel, d.at,
      coalesce(d.output->>'model', d.input->>'model') as model, d."reviewId" as review_id,
      case e.type when 'budget.exceeded' then d.reason when 'policy.blocked' then d.message when 'policy.checked' then d.by when 'runner.event' then d.kind when 'wait.ended' then d.kind
        when 'memory.used' then case when jsonb_typeof(d."memoryIds") = 'array' then jsonb_array_length(d."memoryIds")::text end end as text
    from events e, lateral jsonb_to_record(case when jsonb_typeof(e.data) = 'object' then e.data else '{}'::jsonb end) as d(visit jsonb, attempt jsonb, ms jsonb, "costUsd" jsonb, "tokensIn" jsonb, "tokensOut" jsonb,
      name text, error text, replayed jsonb, count jsonb, parallel jsonb, at text, "reviewId" text, kind text, reason text, message text, by text, "memoryIds" jsonb, input jsonb, output jsonb)`
  const boxes = await db.query(`select ${columns} where e.run_id = $1 and e.type = any($2::text[])`, [runId, BOX_EVENTS])
  const inside = `e.run_id = $1 and (e.type like 'call.%' or e.type = any($2::text[]))`
  const inTypes = ['memory.used', 'runner.event', 'budget.exceeded', 'policy.blocked', 'policy.checked', 'replay.unanswered', 'review.changed']
  const calls = await db.query(`select ${columns} where ${inside} order by e.seq desc limit ${TRACE_CALLS}`, [runId, inTypes])
  const all = calls.length < TRACE_CALLS ? calls.length : ((await db.query(`select count(*)::int as n from events e where ${inside}`, [runId, inTypes]))[0]!.n as number)
  const events = [...boxes, ...calls].sort((a, b) => a.seq - b.seq).map((e: Row): TraceEvent => ({
    seq: e.seq, type: e.type, nodeId: e.node_id, ts: iso(e.ts)!,
    data: given({
      visit: number(e.visit), attempt: number(e.attempt), ms: number(e.ms), costUsd: number(e.cost), tokensIn: number(e.tokens_in), tokensOut: number(e.tokens_out), count: number(e.count), parallel: number(e.parallel),
      name: e.name, model: e.model, error: e.error, at: e.at, reviewId: e.review_id, text: e.text, replayed: e.replayed === true || undefined,
    }),
  }))
  return { events, leftOut: all - calls.length }
}

/** All a trace is built from. Undefined when the workspace has no such run. */
export async function traceInput(db: Database, runId: string, now = Date.now()): Promise<(TraceInput & { purged: boolean; leftOut: number }) | undefined> {
  const run = (await db.query('select id, workflow, bundle_id, status, mode, error, cost_usd, meta, created_at, started_at, finished_at from runs where id = $1', [runId]))[0]
  if (!run) return undefined
  // the events are read first: a box row written after them only makes the picture newer, never one without its start
  const { events, leftOut } = await lightEvents(db, runId)
  const boxes = await db.query('select node_id, visit, attempt, status, error, port, started_at, finished_at, ms, model, tokens_in, tokens_out, cost_usd from node_runs where run_id = $1', [runId])
  const reviews = await db.query(`select id, node_id, status, asked_at, answered_at, answered_by, answer->>'decision' as decision from reviews where run_id = $1 order by asked_at`, [runId])
  const waits = await db.query(`select id, node_id, visit, kind, state, due_at, created_at, ended_at from run_waits where run_id = $1 and kind <> 'person' order by created_at`, [runId])
  const ir = run.bundle_id ? ((await db.query('select ir from bundles where id = $1', [run.bundle_id]))[0]?.ir as WorkflowIR | undefined) : undefined
  return {
    run: { id: run.id, workflow: run.workflow, status: run.status, mode: run.mode, error: run.error, costUsd: run.cost_usd, createdAt: iso(run.created_at)!, startedAt: iso(run.started_at), finishedAt: iso(run.finished_at) },
    boxes: boxes.map((n) => ({ nodeId: n.node_id, visit: n.visit, attempt: n.attempt, status: n.status, error: n.error, port: n.port, startedAt: iso(n.started_at), finishedAt: iso(n.finished_at), ms: n.ms, model: n.model, tokensIn: n.tokens_in, tokensOut: n.tokens_out, costUsd: n.cost_usd })),
    reviews: reviews.map((r) => ({ id: r.id, nodeId: r.node_id, status: r.status, askedAt: iso(r.asked_at)!, answeredAt: iso(r.answered_at), answeredBy: r.answered_by, decision: r.decision })),
    waits: waits.map((w) => ({ id: w.id, nodeId: w.node_id, visit: w.visit, kind: w.kind, state: w.state, until: iso(w.due_at), startedAt: iso(w.created_at)!, endedAt: iso(w.ended_at) })),
    events,
    ...(ir?.nodes && ir.edges ? { graph: traceGraph(ir) } : {}),
    now,
    purged: !!run.meta?.purged,
    leftOut,
  }
}

export interface RunTrace {
  runId: string
  workflow: string
  status: string
  /** The server's time the open spans were measured to. */
  now: string
  root: Span
  totals: TraceTotals
  /** Spans in this answer. Fewer than `totals.spans` when the run is too long to send whole. */
  shown: number
  /** The oldest calls that were not read at all, in a run with more than 20,000. */
  callsLeftOut: number
  /** The recorded data was deleted (retention): times and costs remain, calls do not. */
  purged: boolean
}
export interface SpanPage { span: string; offset: number; total: number; children: Span[] }

export async function runTrace(db: Database, runId: string, o: { limit?: number } = {}): Promise<RunTrace | undefined> {
  const input = await traceInput(db, runId)
  if (!input) return undefined
  const whole = buildTrace(input)
  const root = cutTrace(whole, Math.min(Math.max(o.limit ?? TRACE_SPANS, 1), TRACE_SPANS_MAX))
  return { runId, workflow: input.run.workflow, status: input.run.status, now: new Date(input.now).toISOString(), root, totals: traceTotals(whole), shown: countSpans(root), callsLeftOut: input.leftOut, purged: input.purged }
}

/** What is inside one span, a page at a time: the way to the spans a long run's answer left out. */
export async function spanChildren(db: Database, runId: string, span: string, o: { offset?: number; limit?: number } = {}): Promise<SpanPage | undefined> {
  const input = await traceInput(db, runId)
  if (!input) return undefined
  const offset = Math.max(o.offset ?? 0, 0)
  const page = traceChildren(buildTrace(input), span, offset, Math.min(Math.max(o.limit ?? 200, 1), 500), TRACE_SPANS)
  return page && { span, offset, ...page }
}

/** The texts a box's prompts were made of, by the ids its row keeps: prompt versions, customer texts and approved memories. */
export async function usedTexts(db: Database, ids: string[]) {
  const wanted = [...new Set(ids)]
  const from = (sql: string) => (wanted.length ? db.query(sql, [wanted]) : Promise.resolve([] as Row[]))
  const prompts = await from('select id, key, version, text from prompt_versions where id = any($1::text[]) order by key, version')
  const layers = await from('select l.id, l.key, l.customer, l.version, l.mode, l.text, c.name from prompt_layers l left join client_customers c on c.id = l.customer where l.id = any($1::text[]) order by l.key, l.customer')
  const memories = await from('select id, scope, scope_ref, text, status from memories where id = any($1::text[]) order by created_at')
  return {
    prompts: prompts.map((p) => ({ id: p.id as string, key: p.key as string, version: p.version as number, text: p.text as string })),
    /** `mode` says whether the text came after the prompt (`add`) or was used instead of it (`replace`). */
    customerTexts: layers.map((l) => ({ id: l.id as string, key: l.key as string, customer: l.customer as string, customerName: l.name as string | null, version: l.version as number | null, mode: l.mode as 'add' | 'replace', text: l.text as string })),
    memories: memories.map((m) => ({ id: m.id as string, scope: m.scope as string, scopeRef: m.scope_ref as string | null, text: m.text as string, status: m.status as string })),
  }
}

/** Events in one answer about a box. Each can hold a whole model call. */
export const STEP_EVENTS = 100

/**
 * One visit of a box with all that was recorded for it: what came in and out, its calls in full, its tries, the person who
 * decided, and the texts its prompts were made of. Hidden values are markers, as everywhere outside a waiting review.
 */
export async function runStep(db: Database, runId: string, nodeId: string, visit: number, o: { after?: number } = {}) {
  const n = (await db.query('select node_id, visit, attempt, status, input, output, error, port, started_at, finished_at, ms, model, prompt_versions, tokens_in, tokens_out, tokens_cached, tokens_cache_write, cost_usd from node_runs where run_id = $1 and node_id = $2 and visit = $3', [runId, nodeId, visit]))[0]
  if (!n) return undefined
  // older progress and memory events do not name the visit: they belong to the one that was working then
  const mine = `run_id = $1 and node_id = $2 and (data->>'visit' = $3 or (data->>'visit' is null and type in ('memory.used', 'runner.event') and ts >= $4::timestamptz and ts <= coalesce($5::timestamptz, now())))`
  const args = [runId, nodeId, String(visit), iso(n.started_at), iso(n.finished_at)]
  const events = await db.query(`select seq, type, ts, data from events where ${mine} and seq > $6 order by seq limit ${STEP_EVENTS}`, [...args, o.after ?? 0])
  const eventsTotal = (await db.query(`select count(*)::int as n from events where ${mine}`, args))[0]!.n as number
  const reviews = await db.query('select id, status, question, data, options, answer, answered_by, asked_at, answered_at, due_at, escalated_at, escalate_to, need from reviews where run_id = $1 and node_id = $2 order by asked_at', [runId, nodeId])
  const votes = await votesFor(db, reviews)
  const memoryIds = events.flatMap((e) => (e.type === 'memory.used' && Array.isArray(e.data?.memoryIds) ? (e.data.memoryIds as string[]) : []))
  const kept = (Array.isArray(n.prompt_versions) ? n.prompt_versions : []) as string[]
  return {
    box: {
      nodeId: n.node_id as string, visit: n.visit as number, attempt: n.attempt as number, status: n.status as string, input: n.input as unknown, output: n.output as unknown, error: n.error as string | null, port: n.port as string | null,
      startedAt: iso(n.started_at), finishedAt: iso(n.finished_at), ms: n.ms as number | null, model: n.model as string | null, tokensIn: n.tokens_in as number, tokensOut: n.tokens_out as number, cachedTokens: n.tokens_cached as number, cacheWriteTokens: n.tokens_cache_write as number, costUsd: n.cost_usd as number,
    },
    events: events.map((e) => ({ seq: e.seq as number, type: e.type as string, ts: iso(e.ts)!, data: e.data as Record<string, any> })),
    eventsTotal,
    reviews: reviews.filter((r) => reviews.length === 1 || String(r.id).endsWith(`_${visit}`)).map((r) => ({ id: r.id as string, status: r.status as string, question: r.question as string | null, data: r.data as unknown, options: r.options as unknown, answer: r.answer as any, answeredBy: r.answered_by as string | null, askedAt: iso(r.asked_at), answeredAt: iso(r.answered_at), ...reviewTerms(r, votes) })),
    /** The approvals a rule asked for before this Action was allowed: who, when, and the review to look at. */
    approvals: events.filter((e) => e.type === 'policy.checked' && e.data?.reviewId).map((e) => ({ reviewId: e.data.reviewId as string, by: (e.data.by ?? null) as string | null, at: e.data.at as string })),
    /** A text typed for one replay has no version: the model call shows it. */
    typedPrompt: kept.includes('override'),
    ...(await usedTexts(db, [...kept, ...memoryIds])),
  }
}
export type RunStep = NonNullable<Awaited<ReturnType<typeof runStep>>>

/** A document that came with this run (or with the run it repeats), by the place its data names. Undefined for any other one. */
export async function runDocument(db: Database, runId: string, ref: string): Promise<{ filename: string; contentType: string } | undefined> {
  const d = (await db.query(
    `select d.filename, d.content_type from documents d join runs r on r.id = $1
     where d.key = $2 and (d.run_id = r.id or d.run_id = r.parent_run_id or strpos(r.input::text, to_jsonb($2::text)::text) > 0)`,
    [runId, ref],
  ))[0]
  return d && { filename: (d.filename as string | null) ?? 'document', contentType: (d.content_type as string | null) ?? 'application/octet-stream' }
}
