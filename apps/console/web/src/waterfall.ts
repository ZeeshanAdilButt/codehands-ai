/** What the run page works out from the trace: the rows of the list, where each bar goes, and the words for a span. */

export type SpanKind = 'run' | 'box' | 'loop' | 'item' | 'try' | 'model' | 'tool' | 'database' | 'http' | 'person' | 'pause' | 'queue'
export type SpanState = 'ok' | 'failed' | 'running' | 'waiting' | 'cancelled'
/** One span of `GET /v1/runs/:id/trace` (packages/core/src/trace.ts). */
export interface Span {
  id: string; kind: SpanKind; name: string; node?: string; visit?: number; attempt?: number; item?: number; count?: number
  start: string; end: string | null; ms: number; waitMs: number; workMs: number; state: SpanState; error?: string; exit?: string
  costUsd: number; tokensIn: number; tokensOut: number; model?: string; replayed?: true; recordedMs?: number; by?: string; decision?: string; reviewId?: string; seq?: number; slowest?: true
  waitFor?: { kind: string; until?: string; expired?: true }
  notes?: { seq: number; type: string; at: string; text?: string }[]
  pos?: number; hidden?: number; children: Span[]
}
export interface Trace {
  runId: string; workflow: string; status: string; now: string; root: Span; shown: number; callsLeftOut: number; purged: boolean
  totals: { spans: number; boxes: number; failed: number; retries: number; modelCalls: number; calls: number; waitMs: number; personMs: number; workMs: number }
}

const WAITS: SpanKind[] = ['person', 'pause', 'queue']
/** An answer from the record of another run made nobody wait. */
export const isWait = (s: Span) => WAITS.includes(s.kind) && !s.replayed
const from = (s: Span) => new Date(s.start).getTime()
const to = (s: Span) => from(s) + s.ms
export const walk = (s: Span, f: (s: Span, parents: Span[]) => void, parents: Span[] = []): void => {
  f(s, parents)
  for (const c of s.children) walk(c, f, [...parents, s])
}
export function findSpan(root: Span, test: (s: Span) => boolean): { span: Span; parents: Span[] } | undefined {
  let hit: { span: Span; parents: Span[] } | undefined
  walk(root, (s, parents) => { if (!hit && test(s)) hit = { span: s, parents } })
  return hit
}

// ---- the time axis --------------------------------------------------------------------------------------------

type Range = [number, number]
const merge = (xs: Range[]): Range[] => {
  const out: Range[] = []
  for (const [a, b] of [...xs].sort((x, y) => x[0] - y[0])) {
    const l = out.at(-1)
    if (l && a <= l[1]) l[1] = Math.max(l[1], b)
    else out.push([a, b])
  }
  return out
}
const without = (xs: Range[], cuts: Range[]): Range[] => cuts.reduce<Range[]>((left, [c, d]) => left.flatMap(([a, b]): Range[] => (d <= a || c >= b ? [[a, b]] : [...(c > a ? [[a, c] as Range] : []), ...(d < b ? [[d, b] as Range] : [])])), xs)

export interface Axis {
  /** Where a moment is, from 0 to 100. */
  at: (ms: number) => number
  /** Waits that are drawn short: a review of six hours would leave nothing to see of the rest. */
  breaks: { left: number; width: number; ms: number }[]
  start: number
  end: number
}
/** A squeezed wait is this wide, in percent; together they take at most a third. */
const BREAK = 7

/**
 * The scale of the list. Time in which nothing worked and the run only waited is squeezed to a short piece, when it is longer
 * than that piece would be at true scale. All other time keeps its true proportion.
 */
export function axisOf(root: Span): Axis {
  const start = from(root)
  const end = Math.max(to(root), start + 1)
  const waits: Range[] = []
  const work: Range[] = []
  walk(root, (s) => {
    if (isWait(s)) waits.push([from(s), to(s)])
    else if (s.kind === 'box') {
      const own: Range[] = []
      walk(s, (x) => { if (isWait(x)) own.push([from(x), to(x)]) })
      work.push(...without([[from(s), to(s)]], merge(own)))
    }
  })
  const idle = without(merge(waits.filter(([a, b]) => b > a)), merge(work.filter(([a, b]) => b > a)))
  const busy = end - start - idle.reduce((n, [a, b]) => n + b - a, 0)
  const width = Math.min(BREAK, 33 / Math.max(idle.length, 1))
  // a wait is squeezed only when that makes it shorter
  let long = idle
  for (;;) {
    const rest = end - start - long.reduce((n, [a, b]) => n + b - a, 0)
    const next = long.filter(([a, b]) => b - a > (rest / (100 - width * long.length)) * width)
    if (next.length === long.length) break
    long = next
  }
  const rest = busy + idle.reduce((n, [a, b]) => n + b - a, 0) - long.reduce((n, [a, b]) => n + b - a, 0)
  const scale = rest > 0 ? (100 - width * long.length) / rest : 0
  const at = (ms: number) => {
    const t = Math.min(Math.max(ms, start), end)
    let x = 0
    let cur = start
    for (const [a, b] of long) {
      if (t <= a) break
      x += (a - cur) * scale + ((Math.min(t, b) - a) / (b - a)) * width
      cur = Math.min(t, b)
      if (t <= b) return x
    }
    return Math.min(100, x + (t - cur) * scale)
  }
  return { at, start, end, breaks: long.map(([a, b]) => ({ left: at(a), width: at(b) - at(a), ms: b - a })) }
}

export interface Bar { left: number; width: number; /** What the time inside went to, for a row that is folded. */ parts: { left: number; width: number; kind: 'call' | 'wait' | 'bad' }[] }
export function barOf(s: Span, axis: Axis, folded: boolean): Bar {
  const left = axis.at(from(s))
  const parts: Bar['parts'] = []
  if (folded && s.kind !== 'item' && s.kind !== 'loop') {
    walk(s, (x) => {
      if (x === s || parts.length > 60 || (x.children.length && !isWait(x))) return
      const l = axis.at(from(x))
      parts.push({ left: l, width: axis.at(to(x)) - l, kind: isWait(x) ? 'wait' : x.state === 'failed' ? 'bad' : 'call' })
    })
  }
  return { left, width: axis.at(to(s)) - left, parts }
}

// ---- rows -----------------------------------------------------------------------------------------------------

export type Show = 'all' | 'problems' | 'models' | 'waits'
export const matches = (s: Span, show: Show) =>
  show === 'all' ? true : show === 'problems' ? s.state === 'failed' : show === 'models' ? s.kind === 'model' : isWait(s)
export interface TraceRow { span: Span; depth: number; open: boolean; canOpen: boolean; parents: string[] }
/** A line that says more spans exist than the page has. */
export interface MoreRow { more: number; parent: Span; depth: number; after: number }

/** Open at first: the run itself, and whatever holds the span that is looked at. */
export const openFor = (parents: Span[]) => parents.map((p) => p.id)

export function rowsOf(root: Span, open: ReadonlySet<string>, show: Show = 'all'): (TraceRow | MoreRow)[] {
  const out: (TraceRow | MoreRow)[] = []
  const has = new Map<Span, boolean>()
  const holds = (s: Span): boolean => {
    const known = has.get(s)
    if (known !== undefined) return known
    // every child is asked, so that all answers are known
    const inside = s.children.map(holds).some(Boolean)
    has.set(s, inside || (s.kind !== 'run' && matches(s, show)))
    return has.get(s)!
  }
  const add = (s: Span, depth: number, parents: string[]) => {
    if (s !== root && !holds(s)) return
    const children = show === 'all' ? s.children : s.children.filter(holds)
    const isOpen = s === root || open.has(s.id) || show !== 'all'
    const canOpen = s !== root && show === 'all' && (children.length > 0 || !!s.hidden)
    out.push({ span: s, depth, open: isOpen && children.length > 0, canOpen, parents })
    if (!isOpen) return
    let next = 0
    for (const c of children) {
      // the ones left out are counted where they are missing
      if (show === 'all' && s.hidden && c.pos !== undefined && c.pos > next) out.push({ more: c.pos - next, parent: s, depth: depth + 1, after: next })
      add(c, depth + 1, [...parents, s.id])
      if (c.pos !== undefined) next = c.pos + 1
    }
    const total = s.children.length + (s.hidden ?? 0)
    if (show === 'all' && s.hidden && next < total) out.push({ more: total - next, parent: s, depth: depth + 1, after: next })
  }
  add(root, 0, [])
  return out
}

/** Puts a page of children into the tree: a new tree, the old one stays. */
export function withChildren(root: Span, parent: string, page: Span[]): Span {
  if (root.id !== parent) return root.children.some((c) => c.children.length || c.id === parent || c.hidden) ? { ...root, children: root.children.map((c) => withChildren(c, parent, page)) } : root
  const total = root.children.length + (root.hidden ?? 0)
  const at = new Map(root.children.map((c, i) => [c.pos ?? i, c]))
  for (const c of page) if (c.pos !== undefined) at.set(c.pos, c)
  const children = [...at].sort((a, b) => a[0] - b[0]).map(([pos, c]) => ({ ...c, pos }))
  return { ...root, children, hidden: Math.max(0, total - children.length) }
}

// ---- words ----------------------------------------------------------------------------------------------------

export const STATE_WORDS: Record<SpanState, string> = { ok: 'done', failed: 'failed', running: 'working', waiting: 'waiting', cancelled: 'cancelled' }
/** What a paused step waits for, in the words of the screens. */
export const WAITING_FOR: Record<string, string> = { person: 'Waiting for a person', time: 'Waiting until its time', message: 'Waiting for a reply', child: 'Waiting for another workflow' }

export function nameOf(s: Span, label: (node: string) => string): string {
  switch (s.kind) {
    case 'run': return 'The whole run'
    case 'box': case 'loop': return label(s.name)
    case 'item': return `Item ${(s.item ?? 0) + 1}`
    case 'try': return `Try ${s.attempt ?? 1}`
    case 'person': return s.replayed ? 'Answer from the record' : 'Waiting for a person'
    case 'pause': return s.waitFor ? WAITING_FOR[s.waitFor.kind] ?? 'Waiting' : 'Waiting to try again'
    case 'queue': return 'Waiting for a free worker'
    default: return s.name
  }
}

/** What to look at first: what failed (the innermost box), else what waits, else the run. */
export function firstSpan(root: Span): Span {
  if (root.state === 'failed') {
    let last: Span | undefined
    walk(root, (s) => { if (s.kind === 'box' && s.state === 'failed') last = s })
    if (last) return last
  }
  if (root.state === 'waiting') {
    const w = findSpan(root, (s) => s.kind === 'box' && s.state === 'waiting')
    if (w) return w.span
  }
  return root
}
