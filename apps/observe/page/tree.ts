import type { Span } from '../src/store.ts'

/** What the run panel works out from the steps of a run: the rows, their bars and the marks above them. */
export interface Row { span: Span; depth: number; children: number; from: number; to: number }

/** The steps under the run itself, each under its parent. A step whose parent is not here stands at the top, so nothing is hidden. */
export function rowsOf(spans: Span[], closed: ReadonlySet<string>, now: number): Row[] {
  const ids = new Set(spans.map((s) => s.id))
  const under = new Map<string, Span[]>()
  for (const s of spans) {
    const parent = s.parentId !== null && s.parentId !== s.id && ids.has(s.parentId) ? s.parentId : ''
    under.set(parent, [...(under.get(parent) ?? []), s])
  }
  const rows: Row[] = []
  const seen = new Set<string>()
  const add = (s: Span, depth: number) => {
    if (seen.has(s.id)) return
    seen.add(s.id)
    const children = under.get(s.id) ?? []
    rows.push({ span: s, depth, children: children.length, from: s.startedAt, to: s.endedAt ?? Math.max(now, s.startedAt) })
    if (!closed.has(s.id)) for (const c of children) add(c, depth + 1)
    else for (const c of children) skip(c)
  }
  const skip = (s: Span) => { if (!seen.has(s.id)) { seen.add(s.id); for (const c of under.get(s.id) ?? []) skip(c) } }
  for (const s of under.get('') ?? []) add(s, 0)
  // steps that name each other as parent are reached from nowhere
  for (const s of spans) add(s, 0)
  return rows
}

/** Round marks from 0 to just past `ms`, four to six of them. */
export function marks(ms: number): number[] {
  const rough = Math.max(ms, 1) / 4
  const ten = 10 ** Math.floor(Math.log10(rough))
  const step = [1, 2, 5, 10].map((n) => n * ten).find((n) => n >= rough)!
  const count = Math.ceil(Math.max(ms, 1) / step)
  return Array.from({ length: count + 1 }, (_, i) => i * step)
}
