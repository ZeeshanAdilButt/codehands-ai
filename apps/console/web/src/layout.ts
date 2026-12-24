/**
 * Layout and fit logic for the workflow canvas. Pure functions, no React, so they can be tested without a browser.
 *
 * The layout is layered: every box gets a rank (its longest distance from the start, loop-back arrows ignored). Ranks run left
 * to right and wrap into rows when the canvas is not wide enough, so a long flow is a readable block and not a thin strip.
 * Boxes of the same rank (the branches of a route or decision) stack on top of each other inside their row.
 */

export const BOX_W = 232
export const BOX_H = 140
export const COL_GAP = 64
export const LANE_GAP = 28
export const ROW_GAP = 72

export interface LNode { id: string; kind?: string }
export interface LEdge { from: string; to: string }
export interface Pos { x: number; y: number }
export interface Bounds { x: number; y: number; w: number; h: number }
export interface Viewport { x: number; y: number; zoom: number }

/** Rank of every box: longest path from the start over the arrows that do not close a loop. Unreachable boxes start at 0. */
export function assignRanks(nodes: LNode[], edges: LEdge[]): Map<string, number> {
  const ids = new Set(nodes.map((n) => n.id))
  const out = new Map<string, string[]>()
  const hasIn = new Set<string>()
  for (const e of edges) {
    if (!ids.has(e.from) || !ids.has(e.to) || e.from === e.to) continue
    out.set(e.from, [...(out.get(e.from) ?? []), e.to])
    hasIn.add(e.to)
  }
  // find the arrows that close a loop by a depth first walk from the start (trigger first, then boxes nothing points at)
  const roots = [...nodes.filter((n) => n.kind === 'trigger'), ...nodes.filter((n) => n.kind !== 'trigger' && !hasIn.has(n.id)), ...nodes].map((n) => n.id)
  const state = new Map<string, 1 | 2>()
  const back = new Set<string>()
  const walk = (id: string) => {
    state.set(id, 1)
    for (const to of out.get(id) ?? []) {
      if (state.get(to) === 1) back.add(`${id}>${to}`)
      else if (!state.has(to)) walk(to)
    }
    state.set(id, 2)
  }
  for (const r of roots) if (!state.has(r)) walk(r)

  // longest path over what is left (a DAG), in topological order
  const fwd = new Map<string, string[]>()
  const indeg = new Map<string, number>(nodes.map((n) => [n.id, 0]))
  for (const [from, tos] of out) for (const to of tos) {
    if (back.has(`${from}>${to}`)) continue
    fwd.set(from, [...(fwd.get(from) ?? []), to])
    indeg.set(to, (indeg.get(to) ?? 0) + 1)
  }
  const rank = new Map<string, number>(nodes.map((n) => [n.id, 0]))
  const queue = nodes.filter((n) => indeg.get(n.id) === 0).map((n) => n.id)
  while (queue.length) {
    const id = queue.shift()!
    for (const to of fwd.get(id) ?? []) {
      rank.set(to, Math.max(rank.get(to)!, rank.get(id)! + 1))
      indeg.set(to, indeg.get(to)! - 1)
      if (indeg.get(to) === 0) queue.push(to)
    }
  }
  return rank
}

/** How many ranks fit side by side: as many as the width allows at a readable zoom, then balanced so the last row is not a stub. */
export function chooseCols(ranks: number, width: number, minZoom = 0.7, padding = 24): number {
  if (ranks <= 1) return 1
  const usable = width / minZoom - 2 * padding + COL_GAP
  const byWidth = Math.max(1, Math.floor(usable / (BOX_W + COL_GAP)))
  const rows = Math.ceil(ranks / byWidth)
  return Math.max(1, Math.ceil(ranks / rows))
}

/** Positions for every box (top left corner). `cols` is the number of ranks per row. */
export function layoutGraph(nodes: LNode[], edges: LEdge[], cols: number): Map<string, Pos> {
  const pos = new Map<string, Pos>()
  if (!nodes.length) return pos
  const rank = assignRanks(nodes, edges)
  const maxRank = Math.max(...rank.values())
  const lanes: string[][] = Array.from({ length: maxRank + 1 }, () => [])
  nodes.forEach((n) => lanes[rank.get(n.id)!].push(n.id))

  // order the boxes inside a rank by where their parents sit, so arrows cross as little as possible
  const index = new Map<string, number>()
  lanes[0].forEach((id, i) => index.set(id, i))
  const parents = new Map<string, string[]>()
  for (const e of edges) if ((rank.get(e.from) ?? 0) < (rank.get(e.to) ?? 0)) parents.set(e.to, [...(parents.get(e.to) ?? []), e.from])
  for (let r = 1; r <= maxRank; r++) {
    const key = (id: string) => {
      const ps = (parents.get(id) ?? []).filter((p) => index.has(p))
      return ps.length ? ps.reduce((s, p) => s + index.get(p)!, 0) / ps.length : Infinity
    }
    const first = new Map(lanes[r].map((id, i) => [id, i]))
    lanes[r].sort((a, b) => key(a) - key(b) || first.get(a)! - first.get(b)!)
    lanes[r].forEach((id, i) => index.set(id, i))
  }

  const c = Math.max(1, Math.floor(cols))
  const rows = Math.ceil(lanes.length / c)
  const step = BOX_H + LANE_GAP
  let top = 0
  for (let row = 0; row < rows; row++) {
    const band = lanes.slice(row * c, row * c + c)
    const tall = Math.max(...band.map((l) => l.length))
    band.forEach((lane, col) => {
      const lift = ((tall - lane.length) * step) / 2
      lane.forEach((id, i) => pos.set(id, { x: col * (BOX_W + COL_GAP), y: top + lift + i * step }))
    })
    top += tall * step - LANE_GAP + ROW_GAP
  }
  return pos
}

export function boundsOf(pos: Iterable<Pos>, w = BOX_W, h = BOX_H): Bounds | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const p of pos) {
    x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x + w); y1 = Math.max(y1, p.y + h)
  }
  return Number.isFinite(x0) ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null
}

export interface FitOptions { padding?: number; /** extra room above the boxes, for the toolbar */ top?: number; /** extra room below the boxes, for the zoom buttons */ bottom?: number; minZoom?: number; maxZoom?: number }

/**
 * The viewport that shows the whole flow. If the flow is too big to fit at the minimum zoom, the zoom stays readable and the view
 * starts at the top left (the beginning of the flow) instead of shrinking everything or centring on the middle.
 */
export function computeFit(b: Bounds, size: { w: number; h: number }, { padding = 24, top = 0, bottom = 0, minZoom = 0.7, maxZoom = 1 }: FitOptions = {}): Viewport {
  const availW = Math.max(1, size.w - 2 * padding)
  const availH = Math.max(1, size.h - 2 * padding - top - bottom)
  const wanted = Math.min(availW / b.w, availH / b.h)
  const zoom = Math.min(maxZoom, Math.max(minZoom, wanted))
  if (wanted < minZoom) return { zoom, x: padding - b.x * zoom, y: padding + top - b.y * zoom }
  return { zoom, x: (size.w - b.w * zoom) / 2 - b.x * zoom, y: top + (size.h - top - bottom - b.h * zoom) / 2 - b.y * zoom }
}
