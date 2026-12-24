import { describe, expect, it } from 'vitest'
import { axisOf, barOf, findSpan, firstSpan, nameOf, rowsOf, withChildren, type Span, type SpanKind } from '../web/src/waterfall.ts'

const T0 = Date.parse('2026-01-05T10:00:00.000Z')
const span = (kind: SpanKind, id: string, from: number, ms: number, o: Partial<Span> = {}): Span => ({
  id, kind, name: id, start: new Date(T0 + from).toISOString(), end: new Date(T0 + from + ms).toISOString(), ms, waitMs: 0, workMs: ms, state: 'ok', costUsd: 0, tokensIn: 0, tokensOut: 0, children: [], ...o,
})
const HOUR = 3_600_000
const shape = (rows: ReturnType<typeof rowsOf>) => rows.map((r) => ('more' in r ? `${' '.repeat(r.depth)}+${r.more}@${r.after}` : `${' '.repeat(r.depth)}${r.span.id}`))

describe('the time axis', () => {
  it('is true to scale while nothing waits long', () => {
    const a = axisOf(span('run', 'run', 0, 1000, { children: [span('box', 'a', 0, 250), span('box', 'b', 250, 750)] }))
    expect(a.breaks).toEqual([])
    expect([a.at(T0), a.at(T0 + 250), a.at(T0 + 1000), a.at(T0 + 9999)]).toEqual([0, 25, 100, 100])
  })

  it('draws six hours of waiting short, so the two seconds of work can be seen', () => {
    const root = span('run', 'run', 0, 6 * HOUR + 2000, { children: [
      span('box', 'a', 0, 1000),
      span('box', 'check', 1000, 6 * HOUR + 500, { children: [span('person', 'p', 1000, 6 * HOUR)] }),
      span('box', 'b', 6 * HOUR + 1500, 500),
    ] })
    const a = axisOf(root)
    expect(a.breaks).toHaveLength(1)
    expect(a.breaks[0]).toMatchObject({ ms: 6 * HOUR })
    expect(a.breaks[0]!.width).toBeCloseTo(7)
    expect(barOf(root.children[0]!, a, true).width).toBeCloseTo(46.5)
    expect(a.at(T0 + 6 * HOUR + 2000)).toBeCloseTo(100)
    // still in order everywhere
    const xs = Array.from({ length: 50 }, (_, i) => a.at(T0 + (i * root.ms) / 49))
    expect(xs).toEqual([...xs].sort((x, y) => x - y))
  })

  it('a wait beside work that goes on is not squeezed', () => {
    const root = span('run', 'run', 0, 10_000, { children: [span('box', 'work', 0, 10_000), span('box', 'check', 0, 9000, { children: [span('person', 'p', 0, 9000)] })] })
    expect(axisOf(root).breaks).toEqual([])
  })

  it('a run that only waited, or took no time, still has a scale', () => {
    const only = axisOf(span('run', 'run', 0, HOUR, { children: [span('person', 'p', 0, HOUR)] }))
    expect(only.at(T0 + HOUR)).toBeGreaterThan(0)
    expect(Number.isFinite(axisOf(span('run', 'run', 0, 0)).at(T0))).toBe(true)
  })

  it('a folded box shows what its time went to', () => {
    const box = span('box', 'a', 0, 1000, { children: [span('model', 'm', 100, 500), span('http', 'h', 700, 100, { state: 'failed' }), span('person', 'p', 800, 200)] })
    const a = axisOf(span('run', 'run', 0, 1000, { children: [box, span('box', 'z', 0, 1000)] }))
    expect(barOf(box, a, true).parts.map((x) => [x.kind, Math.round(x.left), Math.round(x.width)])).toEqual([['call', 10, 50], ['bad', 70, 10], ['wait', 80, 20]])
    expect(barOf(box, a, false).parts).toEqual([])
  })
})

describe('the rows', () => {
  const root = span('run', 'run', 0, 100, { children: [
    span('box', 'a', 0, 10, { children: [span('model', 'm', 1, 5)] }),
    span('loop', 'lines', 10, 50, { hidden: 6, children: [span('item', 'i0', 10, 5, { item: 0, pos: 0 }), span('item', 'i4', 30, 5, { item: 4, pos: 4, state: 'failed', children: [span('box', 'look', 30, 5, { state: 'failed' })] })] }),
  ] })

  it('boxes at first, and what is inside when it is opened', () => {
    expect(shape(rowsOf(root, new Set()))).toEqual(['run', ' a', ' lines'])
    expect(shape(rowsOf(root, new Set(['a'])))).toEqual(['run', ' a', '  m', ' lines'])
  })

  it('says where spans are left out, and takes them in when they come', () => {
    expect(shape(rowsOf(root, new Set(['lines'])))).toEqual(['run', ' a', ' lines', '  i0', '  +3@1', '  i4', '  +3@5'])
    const more = withChildren(root, 'lines', [1, 2, 3].map((n) => span('item', `i${n}`, 10 + n, 1, { item: n, pos: n })))
    expect(shape(rowsOf(more, new Set(['lines'])))).toEqual(['run', ' a', ' lines', '  i0', '  i1', '  i2', '  i3', '  i4', '  +3@5'])
    expect(root.children[1]!.children).toHaveLength(2)
  })

  it('a filter opens the way to what it shows', () => {
    expect(shape(rowsOf(root, new Set(), 'problems'))).toEqual(['run', ' lines', '  i4', '   look'])
    expect(shape(rowsOf(root, new Set(), 'models'))).toEqual(['run', ' a', '  m'])
    expect(shape(rowsOf(root, new Set(), 'waits'))).toEqual(['run'])
  })

  it('looks first at the box that failed or waits, else at the run', () => {
    expect(firstSpan({ ...root, state: 'failed' }).id).toBe('look')
    expect(firstSpan(root).id).toBe('run')
    expect(firstSpan({ ...root, state: 'waiting', children: [span('box', 'check', 0, 1, { state: 'waiting' })] }).id).toBe('check')
    expect(findSpan(root, (s) => s.id === 'look')!.parents.map((p) => p.id)).toEqual(['run', 'lines', 'i4'])
  })

  it('names every kind of span in words', () => {
    const label = (n: string) => `<${n}>`
    expect([root, root.children[0]!, root.children[1]!.children[1]!, span('try', 't', 0, 1, { attempt: 2 }), span('person', 'p', 0, 1), span('queue', 'q', 0, 1), span('http', 'shop', 0, 1)].map((s) => nameOf(s, label))).toEqual(['The whole run', '<a>', 'Item 5', 'Try 2', 'Waiting for a person', 'Waiting for a free worker', 'shop'])
  })
})
