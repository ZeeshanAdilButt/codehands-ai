/**
 * The trace of a run: one tree of spans, built from what the run already recorded (its row, one row per box visit, its
 * reviews and its events). Nothing here reads a database or a clock, so the run page, an overview screen and an export can
 * all use the same tree.
 *
 *   run
 *     box                  one visit of a box
 *       try                only when the box needed more than one
 *         model, tool, database, http
 *         person           the wait for an answer
 *         pause            with `waitFor`: a time, a message or another run
 *       pause              the wait until the next try (retry_for)
 *     loop                 a for-each
 *       item               one item of its list, with the boxes it went through
 *     queue                waiting for a free worker, when that took a second or more
 *
 * A span carries ids, names, times, states, tokens and cost, never a prompt, an input or an output. An error message can
 * quote one, so whoever sends spans to another system leaves `error` out or cleans it.
 */
import { exitTarget, type TraceGraph } from './trace-graph.ts'

export type SpanKind = 'run' | 'box' | 'loop' | 'item' | 'try' | 'model' | 'tool' | 'database' | 'http' | 'person' | 'pause' | 'queue'
export type SpanState = 'ok' | 'failed' | 'running' | 'waiting' | 'cancelled'
export const WAIT_KINDS: readonly SpanKind[] = ['person', 'pause', 'queue']
const isWait = (s: { kind: SpanKind }) => WAIT_KINDS.includes(s.kind)

/** Something that happened inside a span and has no length of its own. */
export interface SpanNote {
  seq: number
  type: string
  at: string
  text?: string
}

export interface Span {
  /** Stable for the life of the run: `box:read:1`, `item:lines:1:3`, `call:57`. */
  id: string
  kind: SpanKind
  /** The box id, the model, tool or connection name; for a run its workflow. */
  name: string
  node?: string
  visit?: number
  attempt?: number
  /** The place in the list, from 0. */
  item?: number
  /** Items in the list of a for-each. */
  count?: number
  start: string
  /** null while it is still going. */
  end: string | null
  /** From start to end, or to now. */
  ms: number
  /** Of that, the time spent waiting: for a person, the next try or a free worker. */
  waitMs: number
  workMs: number
  state: SpanState
  error?: string
  /** The exit a box left through, when it is not the only one. */
  exit?: string
  costUsd: number
  tokensIn: number
  tokensOut: number
  model?: string
  /** Answered from the record of another run. `recordedMs` is how long the real call took then. */
  replayed?: true
  recordedMs?: number
  /** Who answered a review. */
  by?: string
  decision?: string
  reviewId?: string
  /** On a pause that is not between two tries: what for, and when it ends by itself. */
  waitFor?: { kind: string; until?: string; expired?: true }
  /** The event the span was read from, for a call. */
  seq?: number
  /** On the slowest path: see `markSlowest`. */
  slowest?: true
  notes?: SpanNote[]
  /** Its place among its parent's children, when some of those were left out. */
  pos?: number
  /** Children that were left out of this answer. */
  hidden?: number
  children: Span[]
}

export interface TraceRun {
  id: string
  workflow: string
  status: string
  mode?: string
  error?: string | null
  costUsd?: number
  createdAt: string
  startedAt?: string | null
  finishedAt?: string | null
}
export interface TraceBox {
  nodeId: string
  visit: number
  attempt: number
  status: string
  error?: string | null
  port?: string | null
  startedAt?: string | null
  finishedAt?: string | null
  ms?: number | null
  model?: string | null
  tokensIn?: number
  tokensOut?: number
  costUsd?: number
}
export interface TraceReview {
  id: string
  nodeId: string
  status: string
  askedAt: string
  answeredAt?: string | null
  answeredBy?: string | null
  decision?: string | null
}
/** A wait for something other than a person: see `run_waits`. */
export interface TraceWait {
  id: string
  nodeId: string
  visit: number
  kind: string
  state: string
  until?: string | null
  startedAt: string
  endedAt?: string | null
}
/** One event with only what the tree needs. A purged event has no `data` fields left. */
export interface TraceEvent {
  seq: number
  type: string
  nodeId?: string | null
  ts: string
  data: {
    visit?: number; attempt?: number; ms?: number; costUsd?: number; tokensIn?: number; tokensOut?: number; name?: string; model?: string
    error?: string; replayed?: boolean; noop?: boolean; count?: number; parallel?: number; at?: string; port?: string; reviewId?: string; text?: string
  }
}
export interface TraceInput {
  run: TraceRun
  boxes: TraceBox[]
  reviews: TraceReview[]
  waits?: TraceWait[]
  events: TraceEvent[]
  graph?: TraceGraph
  now: number
}

const CALL: Record<string, SpanKind> = { 'call.model': 'model', 'call.tool': 'tool', 'call.connection': 'database', 'call.http': 'http' }
const NOTES = new Set(['memory.used', 'runner.event', 'budget.exceeded', 'policy.blocked', 'policy.checked', 'replay.unanswered', 'review.changed'])
/** Waiting for a worker is only worth a row when a person would notice it. */
const QUEUE_SHOWN_MS = 1000
/** A long tool can report thousands of steps: the newest are kept. */
const MAX_NOTES = 50

const at = (iso: string) => new Date(iso).getTime()
const iso = (ms: number) => new Date(ms).toISOString()
const OVER = ['finished', 'failed', 'cancelled']

/** Builds the tree. Children are in the order things happened. */
export function buildTrace(input: TraceInput): Span {
  const { run, events, now } = input
  const over = OVER.includes(run.status)
  const began = at(run.startedAt ?? run.createdAt)
  const last = events.reduce((m, e) => Math.max(m, at(e.ts)), began)
  /** What is still open is open until now, or until the run ended. */
  const stop = over ? Math.max(began, run.finishedAt ? at(run.finishedAt) : last) : Math.max(now, last)
  const openState: SpanState = run.status === 'failed' ? 'failed' : run.status === 'cancelled' ? 'cancelled' : 'running'

  const span = (o: Pick<Span, 'id' | 'kind' | 'name' | 'state'> & Partial<Span> & { from: number; to: number | null }): Span => {
    const { from, to, ...rest } = o
    return { start: iso(from), end: to === null ? null : iso(Math.max(from, to)), ms: Math.max(0, (to ?? stop) - from), waitMs: 0, workMs: 0, costUsd: 0, tokensIn: 0, tokensOut: 0, children: [], ...rest }
  }
  const startOf = (s: Span) => at(s.start)
  const endOf = (s: Span) => (s.end ? at(s.end) : stop)

  const root = span({ id: 'run', kind: 'run', name: run.workflow, from: began, to: over ? stop : null, state: run.status === 'finished' ? 'ok' : run.status === 'waiting' ? 'waiting' : openState, ...(run.error ? { error: run.error } : {}) })
  const queued = began - at(run.createdAt)
  if (run.startedAt && queued >= QUEUE_SHOWN_MS) {
    root.start = run.createdAt
    root.ms += queued
    root.children.push(span({ id: 'queue', kind: 'queue', name: 'queue', from: at(run.createdAt), to: began, state: 'ok' }))
  }

  // ---- the box visits, in the order they started ----
  const byVisit = new Map<string, TraceEvent[]>()
  const loopStarts = new Map<string, TraceEvent[]>()
  const loopEnds = new Map<string, TraceEvent[]>()
  const seqOf = new Map<string, number>()
  const loops = new Set(input.graph?.loops ?? [])
  for (const e of events) if (e.type === 'node.started' && e.nodeId && e.data.count !== undefined) loops.add(e.nodeId)
  const seen = new Map<string, number>()
  const loose: TraceEvent[] = []
  for (const e of events) {
    if (!e.nodeId) { if (NOTES.has(e.type)) loose.push(e); continue }
    if (loops.has(e.nodeId)) {
      const m = e.type === 'node.started' ? loopStarts : e.type === 'node.finished' ? loopEnds : undefined
      if (m) m.set(e.nodeId, [...(m.get(e.nodeId) ?? []), e])
      else if (NOTES.has(e.type)) loose.push(e)
      continue
    }
    let visit = e.data.visit
    if (e.type === 'node.started') {
      // a purged event lost its visit; each visit starts once, so the count says which one it was
      const n = (seen.get(e.nodeId) ?? 0) + 1
      seen.set(e.nodeId, n)
      visit ??= n
      seqOf.set(`${e.nodeId}#${visit}`, e.seq)
    }
    if (visit === undefined) { loose.push(e); continue }
    const k = `${e.nodeId}#${visit}`
    const list = byVisit.get(k)
    if (list) list.push(e)
    else byVisit.set(k, [e])
  }
  const rows = new Map(input.boxes.map((b) => [`${b.nodeId}#${b.visit}`, b]))
  // the event is written a moment before the row: a page that loads in between still shows the box
  for (const k of seqOf.keys()) {
    if (rows.has(k)) continue
    const e = byVisit.get(k)!.find((x) => x.type === 'node.started')!
    rows.set(k, { nodeId: e.nodeId!, visit: Number(k.slice(k.lastIndexOf('#') + 1)), attempt: 1, status: 'running', startedAt: e.ts })
  }
  interface Visit { row: TraceBox; seq: number | undefined; span: Span }
  const reviews = new Map<string, TraceReview[]>()
  for (const r of input.reviews) reviews.set(r.nodeId, [...(reviews.get(r.nodeId) ?? []), r])

  const visits: Visit[] = [...rows].map(([k, row]) => {
    const own = byVisit.get(k) ?? []
    const started = own.find((e) => e.type === 'node.started')
    const from = started ? at(started.ts) : at(row.startedAt ?? run.createdAt)
    const done = ['ok', 'failed', 'cancelled', 'skipped'].includes(row.status)
    const ended = [...own].reverse().find((e) => e.type === 'node.finished' || e.type === 'node.failed')
    const to = done ? (ended ? at(ended.ts) : row.finishedAt ? at(row.finishedAt) : from + (row.ms ?? 0)) : over ? stop : null
    const s = span({
      id: `box:${row.nodeId}:${row.visit}`, kind: 'box', name: row.nodeId, node: row.nodeId, visit: row.visit, attempt: row.attempt, from, to,
      state: row.status === 'ok' || row.status === 'skipped' ? 'ok' : row.status === 'failed' ? 'failed' : row.status === 'cancelled' ? 'cancelled' : row.status === 'retrying' && !over ? 'waiting' : openState,
      ...(row.error && row.status !== 'ok' ? { error: row.error } : !done && run.status === 'failed' && run.error ? { error: run.error } : {}),
      ...(row.port && row.port !== 'default' ? { exit: row.port } : {}),
      ...(row.model ? { model: row.model } : {}),
    })
    fillBox(s, row, own, (reviews.get(row.nodeId) ?? []).filter((r) => r.id.endsWith(`_${row.visit}`) || (reviews.get(row.nodeId)!.length === 1 && !/_\d+$/.test(r.id))), (input.waits ?? []).filter((w) => w.nodeId === row.nodeId && w.visit === row.visit))
    return { row, seq: seqOf.get(k), span: s }
  })
  visits.sort((a, b) => (a.seq !== undefined && b.seq !== undefined ? a.seq - b.seq : startOf(a.span) - startOf(b.span)) || a.row.visit - b.row.visit)

  /** Tries, calls, waits and notes of one visit. */
  function fillBox(box: Span, row: TraceBox, own: TraceEvent[], asked: TraceReview[], held: TraceWait[]) {
    const from = startOf(box)
    const to = endOf(box)
    const inside = (t: number) => Math.min(Math.max(t, from), to)
    const tries: Span[] = []
    let next = from
    let paused = false
    for (const e of own) {
      if (e.type !== 'node.retried' && e.type !== 'node.retry_scheduled') continue
      const n = e.data.attempt ?? tries.length + 1
      const end = inside(at(e.ts))
      tries.push(span({ id: `try:${row.nodeId}:${row.visit}:${n}`, kind: 'try', name: row.nodeId, node: row.nodeId, visit: row.visit, attempt: n, from: Math.min(next, end), to: end, state: 'failed', ...(e.data.error ? { error: e.data.error } : {}) }))
      next = end
      if (e.type === 'node.retry_scheduled') {
        const again = e.data.at ? at(e.data.at) : end
        paused = !over && again > now
        const until = paused ? null : inside(again)
        box.children.push(span({ id: `pause:${e.seq}`, kind: 'pause', name: row.nodeId, node: row.nodeId, visit: row.visit, from: end, to: until, state: paused ? 'waiting' : 'ok' }))
        next = until ?? to
      }
    }
    if (tries.length && !paused) {
      const n = Math.max(row.attempt, (tries.at(-1)!.attempt ?? 0) + 1)
      // the last failed try ends the box: it has no event of its own, the box's own end is its end
      if (next < to || box.end === null || row.status === 'ok') tries.push(span({ id: `try:${row.nodeId}:${row.visit}:${n}`, kind: 'try', name: row.nodeId, node: row.nodeId, visit: row.visit, attempt: n, from: next, to: box.end === null ? null : to, state: box.state, ...(box.error ? { error: box.error } : {}) }))
    }
    // runs recorded before the harness kept the number of tries of a failed box say 1
    if (tries.length) box.attempt = Math.max(box.attempt ?? 1, tries.at(-1)!.attempt ?? 1)
    box.children.push(...tries)
    const home = (t: number, attempt?: number) => tries.find((x) => x.attempt === attempt) ?? tries.find((x) => t >= startOf(x) && t <= endOf(x)) ?? box

    for (const e of own) {
      const kind = CALL[e.type]
      if (kind) {
        const end = inside(at(e.ts))
        const parent = home(end, e.data.attempt)
        const took = e.data.replayed ? 0 : e.data.ms ?? 0
        const c = span({
          id: `call:${e.seq}`, kind, name: (kind === 'model' ? e.data.model : undefined) ?? e.data.name ?? kind, node: row.nodeId, visit: row.visit, seq: e.seq,
          from: Math.max(end - took, startOf(parent)), to: end, state: e.data.error ? 'failed' : 'ok',
          ...(e.data.error ? { error: e.data.error } : {}), ...(e.data.attempt ? { attempt: e.data.attempt } : {}),
          ...(e.data.replayed ? { replayed: true as const, recordedMs: e.data.ms ?? 0 } : {}),
          costUsd: e.data.costUsd ?? 0, tokensIn: e.data.tokensIn ?? 0, tokensOut: e.data.tokensOut ?? 0,
        })
        if (e.data.text) note(c, e)
        parent.children.push(c)
      } else if (NOTES.has(e.type)) note(home(at(e.ts)), e)
    }
    for (const r of asked) {
      const open = r.status === 'asked'
      const start = inside(at(r.askedAt))
      const parent = home(start)
      const answered = own.find((e) => e.type === 'review.answered' || e.type === 'review.expired')
      const end = r.answeredAt ? inside(at(r.answeredAt)) : open && !over ? null : answered ? inside(at(answered.ts)) : to
      parent.children.push(span({
        id: `person:${r.id}`, kind: 'person', name: row.nodeId, node: row.nodeId, visit: row.visit, reviewId: r.id, from: start, to: end,
        state: open && !over ? 'waiting' : r.status === 'answered' || r.status === 'expired' ? 'ok' : 'cancelled', ...(r.answeredBy ? { by: r.answeredBy } : {}), ...(r.decision ?? (r.status === 'expired' && 'expired') ? { decision: r.decision ?? 'expired' } : {}),
      }))
      if (open && !over) { box.state = 'waiting'; parent.state = 'waiting' }
      // from the answer until a worker picked the run up again
      if (answered && end !== null && at(answered.ts) - end >= QUEUE_SHOWN_MS) parent.children.push(span({ id: `queue:${r.id}`, kind: 'queue', name: 'queue', node: row.nodeId, visit: row.visit, from: end, to: inside(at(answered.ts)), state: 'ok' }))
    }
    for (const w of held) {
      const open = w.state === 'open' && !over
      const start = inside(at(w.startedAt))
      const parent = home(start)
      const end = w.endedAt ? inside(at(w.endedAt)) : open ? null : to
      parent.children.push(span({
        id: `wait:${w.id}`, kind: 'pause', name: row.nodeId, node: row.nodeId, visit: row.visit, from: start, to: end, state: open ? 'waiting' : w.state === 'closed' || w.state === 'open' ? 'cancelled' : 'ok',
        waitFor: { kind: w.kind, ...(w.until ? { until: w.until } : {}), ...(w.state === 'expired' ? { expired: true as const } : {}) },
      }))
      if (open) { box.state = 'waiting'; parent.state = 'waiting' }
      const went = own.find((e) => e.type === 'wait.ended')
      if (went && end !== null && at(went.ts) - end >= QUEUE_SHOWN_MS) parent.children.push(span({ id: `queue:${w.id}`, kind: 'queue', name: 'queue', node: row.nodeId, visit: row.visit, from: end, to: inside(at(went.ts)), state: 'ok' }))
    }
    if (!held.length) for (const e of own) if (e.type === 'wait.ended') home(at(e.ts)).children.push(span({ id: `wait:${e.seq}`, kind: 'pause', name: row.nodeId, node: row.nodeId, visit: row.visit, from: inside(at(e.ts)), to: inside(at(e.ts)), state: 'ok', replayed: true, recordedMs: 0, waitFor: { kind: e.data.text ?? 'time' } }))
    // a replay takes the person's answer from the record: it happened, and nobody waited
    if (!asked.length) for (const e of own) if (e.type === 'review.answered' || e.type === 'review.expired') home(at(e.ts)).children.push(span({ id: `person:${e.seq}`, kind: 'person', name: row.nodeId, node: row.nodeId, visit: row.visit, from: inside(at(e.ts)), to: inside(at(e.ts)), state: 'ok', replayed: true, recordedMs: 0 }))
    const calls = tries.flatMap((x) => x.children).concat(box.children)
    const sum = (k: 'costUsd' | 'tokensIn' | 'tokensOut') => calls.reduce((n, c) => n + c[k], 0)
    box.costUsd = row.costUsd || sum('costUsd')
    box.tokensIn = row.tokensIn || sum('tokensIn')
    box.tokensOut = row.tokensOut || sum('tokensOut')
    for (const t of tries) for (const k of ['costUsd', 'tokensIn', 'tokensOut'] as const) t[k] = t.children.reduce((n, c) => n + c[k], 0)
    box.model ??= calls.find((c) => c.kind === 'model')?.name
  }

  function note(s: Span, e: TraceEvent) {
    s.notes = [...(s.notes ?? []), { seq: e.seq, type: e.type, at: e.ts, ...(e.data.text ? { text: e.data.text } : {}) }].slice(-MAX_NOTES)
  }

  // ---- the for-each boxes: which visits belong to which item ----
  const placed = new Set<Visit>()
  const order = new Map<Span, number>(visits.flatMap((v) => (v.seq === undefined ? [] : [[v.span, v.seq] as const])))
  for (const loop of loops) {
    const body = new Set(input.graph?.bodies[loop] ?? [])
    const starts = loopStarts.get(loop) ?? []
    const base = new Map<string, number>()
    starts.forEach((s, k) => {
      const until = starts[k + 1]?.seq ?? Infinity
      const done = (loopEnds.get(loop) ?? []).find((e) => e.seq > s.seq && e.seq < until)
      const count = s.data.count
      const items = new Map<number, Visit[]>()
      if ((s.data.parallel ?? 1) > 1) {
        // several at once: a box's visit number is the item's place, whatever finished first
        for (const v of visits) {
          const i = v.row.visit - (base.get(v.row.nodeId) ?? 0) - 1
          if (placed.has(v) || !body.has(v.row.nodeId) || i < 0 || i >= (count ?? 0)) continue
          items.set(i, [...(items.get(i) ?? []), v])
          placed.add(v)
        }
        for (const b of body) base.set(b, (base.get(b) ?? 0) + (count ?? 0))
      } else {
        // one after another: an item is over when a box's exit leads nowhere or back to the for-each
        let i = -1
        let ended = true
        for (const v of visits) {
          if (placed.has(v) || !body.has(v.row.nodeId) || (v.seq ?? Infinity) < s.seq || (v.seq ?? 0) > until) continue
          if (ended) i++
          items.set(i, [...(items.get(i) ?? []), v])
          placed.add(v)
          base.set(v.row.nodeId, Math.max(base.get(v.row.nodeId) ?? 0, v.row.visit))
          // a failed box that the run went on from (on_fail: skip) left through its ordinary exit
          const target = exitTarget(input.graph, v.row.nodeId, v.row.status === 'failed' ? 'default' : v.row.port ?? 'default')
          ended = v.span.end !== null && (!target || target === loop)
        }
      }
      const children = [...items].sort((a, b) => a[0] - b[0]).map(([i, vs]) => {
        const spans = vs.map((v) => v.span)
        const item = span({ id: `item:${loop}:${k + 1}:${i}`, kind: 'item', name: loop, node: loop, visit: k + 1, item: i, from: Math.min(...spans.map(startOf)), to: spans.some((x) => x.end === null) ? null : Math.max(...spans.map(endOf)), state: stateOf(spans) })
        item.children = spans
        const bad = spans.find((x) => x.state === 'failed')
        if (bad?.error) item.error = bad.error
        return total(item)
      })
      const latest = Math.max(at(s.ts), ...children.map(endOf))
      const l = span({
        id: `loop:${loop}:${k + 1}`, kind: 'loop', name: loop, node: loop, visit: k + 1, from: at(s.ts), to: done ? at(done.ts) : over ? latest : null, ...(count !== undefined ? { count } : {}),
        state: done ? 'ok' : over ? openState : children.some((c) => c.state === 'waiting') ? 'waiting' : 'running',
      })
      l.children = children
      if (!done && l.state === 'failed') l.error = children.find((c) => c.state === 'failed')?.error ?? run.error ?? undefined
      order.set(l, s.seq)
      root.children.push(total(l))
    })
  }
  for (const v of visits) if (!placed.has(v)) root.children.push(v.span)

  // ---- events that do not say which visit they belong to: the box that was working then, else the run ----
  for (const e of loose) {
    const t = at(e.ts)
    const v = e.nodeId ? visits.filter((x) => x.row.nodeId === e.nodeId && startOf(x.span) <= t && endOf(x.span) >= t).at(-1) : undefined
    const kind = CALL[e.type]
    if (NOTES.has(e.type)) note(v?.span ?? root, e)
    else if (kind && v) v.span.children.push(span({ id: `call:${e.seq}`, kind, name: e.data.name ?? kind, node: e.nodeId!, visit: v.row.visit, seq: e.seq, from: t, to: t, state: 'ok' }))
  }

  const sort = (s: Span) => {
    s.children.sort((a, b) => (a.kind === 'item' && b.kind === 'item' ? a.item! - b.item! : (order.has(a) && order.has(b) ? order.get(a)! - order.get(b)! : 0) || startOf(a) - startOf(b) || (a.seq ?? 0) - (b.seq ?? 0)))
    s.children.forEach(sort)
  }
  sort(root)
  // between two tries the run itself is only queued for later: what it is doing is waiting
  if (!over && root.state === 'running' && root.children.some((c) => c.state === 'waiting') && !root.children.some((c) => c.state === 'running')) root.state = 'waiting'
  total(root)
  root.costUsd = Math.max(root.costUsd, run.costUsd ?? 0)
  waits(root)
  markSlowest(root)
  return root

  function waits(s: Span): [number, number][] {
    const own: [number, number][] = isWait(s) ? [[startOf(s), endOf(s)]] : merged(s.children.flatMap(waits))
    s.waitMs = Math.min(s.ms, own.reduce((n, [a, b]) => n + b - a, 0))
    s.workMs = s.ms - s.waitMs
    return own
  }
}

const merged = (xs: [number, number][]) => {
  const out: [number, number][] = []
  for (const [a, b] of [...xs].sort((x, y) => x[0] - y[0])) {
    const l = out.at(-1)
    if (l && a <= l[1]) l[1] = Math.max(l[1], b)
    else out.push([a, b])
  }
  return out
}
/** The state of a group: what needs attention first. */
const stateOf = (xs: Span[]): SpanState => (['failed', 'waiting', 'running', 'cancelled'] as const).find((st) => xs.some((x) => x.state === st)) ?? 'ok'
const total = (s: Span): Span => {
  for (const k of ['costUsd', 'tokensIn', 'tokensOut'] as const) s[k] = s.children.reduce((n, c) => n + c[k], 0)
  return s
}

/**
 * Marks where the working time went: from the run down, always the child that worked longest. Inside a box it goes on only
 * while one call or try is at least half of the box, so a small call is never blamed for a slow box.
 */
function markSlowest(root: Span) {
  let s = root
  for (;;) {
    const top = s.children.filter((c) => c.workMs > 0).sort((a, b) => b.workMs - a.workMs)[0]
    if (!top || ((s.kind === 'box' || s.kind === 'try') && top.workMs * 2 < s.workMs)) return
    top.slowest = true
    s = top
  }
}

export const countSpans = (s: Span): number => s.children.reduce((n, c) => n + countSpans(c), 1)

export interface TraceTotals {
  spans: number
  /** Box visits, a for-each counted once each time it ran. */
  boxes: number
  failed: number
  retries: number
  modelCalls: number
  calls: number
  waitMs: number
  personMs: number
  workMs: number
}

/** Numbers over the whole tree. Taken before anything is left out. */
export function traceTotals(root: Span): TraceTotals {
  const t: TraceTotals = { spans: 0, boxes: 0, failed: 0, retries: 0, modelCalls: 0, calls: 0, waitMs: root.waitMs, personMs: 0, workMs: root.workMs }
  const walk = (s: Span) => {
    t.spans++
    if (s.kind === 'box' || s.kind === 'loop') t.boxes++
    if (s.kind === 'box') { t.retries += Math.max(0, (s.attempt ?? 1) - 1); if (s.state === 'failed') t.failed++ }
    if (s.kind === 'model') t.modelCalls++
    if (s.seq !== undefined) t.calls++
    if (s.kind === 'person') t.personMs += s.ms
    s.children.forEach(walk)
  }
  walk(root)
  return t
}

/**
 * The tree with at most `max` spans. What failed, what is still open and the slowest path stay first (with everything above
 * them), then the tree is filled from the top down, so the boxes of a run are there before the calls inside them. A parent
 * says how many of its children were left out (`hidden`), and the ones that are there say their place (`pos`).
 */
export function cutTrace(root: Span, max: number): Span {
  if (countSpans(root) <= max) return root
  const keep = new Set<Span>([root])
  const parent = new Map<Span, Span>()
  const byDepth: Span[] = []
  let level = [root]
  while (level.length) {
    byDepth.push(...level)
    level = level.flatMap((s) => { s.children.forEach((c) => parent.set(c, s)); return s.children })
  }
  const add = (s: Span, limit: number) => {
    const chain: Span[] = []
    for (let x: Span | undefined = s; x && !keep.has(x); x = parent.get(x)) chain.push(x)
    if (keep.size + chain.length > limit) return false
    chain.forEach((x) => keep.add(x))
    return true
  }
  // half of the room at most, so that a run where everything failed still shows its shape
  for (const s of byDepth) if (s.slowest || s.end === null) add(s, max / 2)
  for (const s of byDepth) if (s.state === 'failed' && !add(s, max / 2)) break
  for (const s of byDepth) if (keep.size >= max) break; else add(s, max)
  const copy = (s: Span): Span => {
    const left = s.children.filter((c) => !keep.has(c)).length
    return { ...s, ...(left ? { hidden: left } : {}), children: s.children.flatMap((c, i) => (keep.has(c) ? [{ ...copy(c), ...(left ? { pos: i } : {}) }] : [])) }
  }
  return copy(root)
}

/** The children of one span from a place on, each cut in the same way. Undefined when there is no such span. */
export function traceChildren(root: Span, id: string, offset: number, limit: number, max: number): { children: Span[]; total: number } | undefined {
  const find = (s: Span): Span | undefined => (s.id === id ? s : s.children.reduce<Span | undefined>((r, c) => r ?? find(c), undefined))
  const s = find(root)
  if (!s) return undefined
  const some = { ...s, children: s.children.slice(offset, offset + limit).map((c, i) => ({ ...c, pos: offset + i })) }
  // the asked-for children themselves are always there; only what is inside them is cut
  return { children: cutTrace(some, Math.max(max, some.children.length + 1)).children.map((c) => ({ ...c })), total: s.children.length }
}
