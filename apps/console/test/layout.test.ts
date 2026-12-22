import { describe, expect, it } from 'vitest'
import { BOX_H, BOX_W, assignRanks, boundsOf, chooseCols, computeFit, layoutGraph } from '../web/src/layout.ts'

const chain = (n: number) => ({
  nodes: Array.from({ length: n }, (_, i) => ({ id: `n${i}`, kind: i === 0 ? 'trigger' : 'code' })),
  edges: Array.from({ length: n - 1 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` })),
})
const overlap = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.abs(a.x - b.x) < BOX_W && Math.abs(a.y - b.y) < BOX_H

describe('ranks', () => {
  it('ranks a chain by distance and a branch by the longest path', () => {
    const r = assignRanks(
      [{ id: 'a', kind: 'trigger' }, { id: 'b' }, { id: 'c' }, { id: 'd' }],
      [{ from: 'a', to: 'b' }, { from: 'a', to: 'd' }, { from: 'b', to: 'c' }, { from: 'c', to: 'd' }],
    )
    expect([...r.entries()]).toEqual([['a', 0], ['b', 1], ['c', 2], ['d', 3]])
  })
  it('ignores an arrow that loops back and keeps unreachable boxes at rank 0', () => {
    const r = assignRanks([{ id: 'a', kind: 'trigger' }, { id: 'b' }, { id: 'c' }, { id: 'lonely' }], [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'c', to: 'b' }])
    expect(r.get('b')).toBe(1)
    expect(r.get('c')).toBe(2)
    expect(r.get('lonely')).toBe(0)
  })
  it('survives a self loop, a cycle with no start and unknown ids', () => {
    expect(assignRanks([{ id: 'a' }, { id: 'b' }], [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }, { from: 'a', to: 'a' }, { from: 'x', to: 'a' }]).size).toBe(2)
  })
})

describe('layout', () => {
  it('wraps a long chain into rows instead of one strip', () => {
    const { nodes, edges } = chain(10)
    const cols = chooseCols(10, 1000)
    expect(cols).toBeLessThan(10)
    const pos = layoutGraph(nodes, edges, cols)
    const b = boundsOf(pos.values())!
    expect(b.w / b.h).toBeLessThan(4)
    expect(new Set([...pos.values()].map((p) => p.y)).size).toBeGreaterThan(1)
  })
  it('never puts two boxes on top of each other, with branches, a loop and 25 boxes', () => {
    const nodes = [{ id: 't', kind: 'trigger' }, ...Array.from({ length: 24 }, (_, i) => ({ id: `b${i}` }))]
    const edges = [{ from: 't', to: 'b0' }, { from: 'b0', to: 'b1' }, { from: 'b0', to: 'b2' }, { from: 'b0', to: 'b3' }, ...Array.from({ length: 20 }, (_, i) => ({ from: `b${i + 3}`, to: `b${i + 4}` })), { from: 'b10', to: 'b4' }]
    for (const cols of [1, 2, 3, 5, 30]) {
      const pos = [...layoutGraph(nodes, edges, cols).values()]
      expect(pos).toHaveLength(25)
      for (let i = 0; i < pos.length; i++) for (let j = i + 1; j < pos.length; j++) expect(overlap(pos[i], pos[j])).toBe(false)
    }
  })
  it('stacks branches of a route in one column, in the order of their parents', () => {
    const pos = layoutGraph([{ id: 't', kind: 'trigger' }, { id: 'r' }, { id: 'a' }, { id: 'b' }], [{ from: 't', to: 'r' }, { from: 'r', to: 'a' }, { from: 'r', to: 'b' }], 10)
    expect(pos.get('a')!.x).toBe(pos.get('b')!.x)
    expect(pos.get('a')!.y).toBeLessThan(pos.get('b')!.y)
    expect(pos.get('r')!.y).toBeGreaterThan(pos.get('a')!.y - 1)
  })
  it('is stable: the same graph gives the same positions', () => {
    const { nodes, edges } = chain(7)
    expect([...layoutGraph(nodes, edges, 3)]).toEqual([...layoutGraph(nodes, edges, 3)])
  })
  it('handles an empty graph', () => {
    expect(layoutGraph([], [], 3).size).toBe(0)
    expect(boundsOf([])).toBeNull()
  })
  it('chooses fewer columns on a narrow canvas and balances the rows', () => {
    expect(chooseCols(10, 375)).toBe(1)
    expect(chooseCols(10, 700)).toBe(3)
    expect(chooseCols(10, 1000)).toBe(4)
    expect(chooseCols(10, 3000)).toBe(10)
    expect(chooseCols(1, 100)).toBe(1)
  })
})

describe('fit', () => {
  const b = { x: 0, y: 0, w: 1000, h: 400 }
  it('centres a flow that fits and never zooms past 1', () => {
    const v = computeFit({ x: 0, y: 0, w: 300, h: 200 }, { w: 1000, h: 800 })
    expect(v.zoom).toBe(1)
    expect(v.x).toBe(350)
    expect(v.y).toBe(300)
  })
  it('scales down to fit when that stays readable', () => {
    const v = computeFit(b, { w: 800, h: 600 }, { padding: 20, minZoom: 0.5 })
    expect(v.zoom).toBeCloseTo(0.76, 2)
    expect(b.w * v.zoom + 2 * v.x).toBeCloseTo(800, 5)
  })
  it('keeps the minimum zoom and shows the beginning when the flow is too big', () => {
    const v = computeFit({ x: 100, y: 50, w: 5000, h: 3000 }, { w: 800, h: 600 }, { padding: 24, minZoom: 0.7 })
    expect(v.zoom).toBe(0.7)
    expect(v.x).toBeCloseTo(24 - 100 * 0.7, 5)
    expect(v.y).toBeCloseTo(24 - 50 * 0.7, 5)
  })
  it('keeps room for the toolbar above the boxes', () => {
    const v = computeFit({ x: 0, y: 0, w: 5000, h: 3000 }, { w: 800, h: 600 }, { padding: 24, top: 40, minZoom: 0.7 })
    expect(v.y).toBe(64)
    const w = computeFit({ x: 0, y: 0, w: 300, h: 200 }, { w: 1000, h: 800 }, { top: 40 })
    expect(w.y).toBe(40 + (760 - 200) / 2)
  })
  it('copes with a zero sized container', () => {
    const v = computeFit(b, { w: 0, h: 0 })
    expect(Number.isFinite(v.x) && Number.isFinite(v.y) && v.zoom > 0).toBe(true)
  })
})
