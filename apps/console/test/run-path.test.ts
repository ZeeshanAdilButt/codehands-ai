import { describe, expect, it } from 'vitest'
import { gaveOf, runPath, stepOf } from '../web/src/run-path.ts'
import type { Span, SpanKind } from '../web/src/waterfall.ts'

const span = (kind: SpanKind, node: string, o: Partial<Span> = {}): Span => ({
  id: `${kind}:${node}:${o.item ?? o.visit ?? 0}`, kind, name: node, ...(kind === 'run' ? {} : { node }), start: '2026-01-05T10:00:00.000Z', end: '2026-01-05T10:00:01.000Z', ms: 1, waitMs: 0, workMs: 1, state: 'ok', costUsd: 0, tokensIn: 0, tokensOut: 0, children: [], ...o,
})
const flow = {
  nodes: ['email', 'read', 'check', 'book', 'tell', 'refuse'].map((id) => ({ id, kind: id === 'email' ? 'trigger' : 'code' })),
  edges: [['email', 'default', 'read'], ['read', 'default', 'check'], ['check', 'approved', 'book'], ['check', 'rejected', 'refuse'], ['book', 'default', 'tell']].map(([from, port, to]) => ({ from: from!, port: port!, to: to! })),
}
const way = (root: Span, o?: Parameters<typeof runPath>[3]) => runPath(root, flow, (n) => n, o)
const brief = (r: ReturnType<typeof way>) => r.steps.map((s) => [s.id, s.state, s.note ?? s.port])

describe('the way of a run', () => {
  it('ends where a person is asked, with what each answer leads to', () => {
    const asks = span('box', 'check', { state: 'waiting', end: null, children: [span('person', 'check', { state: 'waiting', end: null })] })
    const r = way(span('run', 'orders', { state: 'waiting', end: null, children: [span('box', 'email'), span('box', 'read'), asks] }))
    expect(brief(r)).toEqual([['email', 'done', undefined], ['read', 'done', undefined], ['check', 'now', 'Waiting for a person'], ['book', 'next', 'approved'], ['refuse', 'next', 'rejected']])
    expect(r.later).toEqual(['tell'])
  })
  it('names the step that asks when the run has no row for it', () => {
    const r = way(span('run', 'orders', { state: 'waiting', end: null, children: [span('box', 'email'), span('box', 'read')] }), { asks: 'check' })
    expect(brief(r).slice(2)).toEqual([['check', 'now', 'Waiting for a person'], ['book', 'next', 'approved'], ['refuse', 'next', 'rejected']])
  })
  it('says what a failure kept from running', () => {
    const r = way(span('run', 'orders', { state: 'failed', children: [span('box', 'email'), span('box', 'read', { state: 'failed' })] }))
    expect(brief(r)).toEqual([['email', 'done', undefined], ['read', 'problem', undefined], ['check', 'next', 'Did not run']])
  })
  it('counts a step inside a for-each once, and opens the for-each', () => {
    const item = (i: number, state: Span['state']) => span('item', 'lines', { item: i, state, children: [span('box', 'check', { visit: i + 1, state })] })
    const loop = span('loop', 'lines', { children: [item(0, 'failed'), item(1, 'ok'), item(2, 'ok')] })
    const root = span('run', 'orders', { children: [span('box', 'email'), loop, span('box', 'book')] })
    const { steps, later } = way(root)
    expect(steps.map((s) => s.id)).toEqual(['email', 'check', 'book'])
    expect(steps[1]).toMatchObject({ state: 'problem', times: 3, failed: 1, span: loop })
    expect(later).toEqual([])
    expect(way(root, { complete: false }).steps[1]).not.toHaveProperty('times')
    expect(stepOf(steps, loop.children[1], [root, loop])).toBe('check')
  })
  it('knows which step of a for-each was clicked, although they open the same row', () => {
    const item = (i: number) => span('item', 'lines', { item: i, children: [span('box', 'read', { visit: i + 1 }), span('box', 'check', { visit: i + 1 })] })
    const loop = span('loop', 'lines', { children: [item(0), item(1)] })
    const root = span('run', 'orders', { children: [loop] })
    const { steps } = way(root)
    expect(steps.map((s) => s.span)).toEqual([loop, loop])
    expect(stepOf(steps, loop, [root], 'check')).toBe('check')
    expect(stepOf(steps, loop, [root], 'read')).toBe('read')
    expect(stepOf(steps, item(1).children[1], [root, loop], 'read')).toBe('check')
  })
  it('shows the way out a step took', () => {
    expect(brief(way(span('run', 'orders', { children: [span('box', 'check', { exit: 'approved' })] })))).toEqual([['check', 'done', 'approved']])
  })
})

describe('the result of a run', () => {
  const model = 'some-model'
  it('is what a model gave and what the last step gave', () => {
    const root = span('run', 'orders', { children: [span('box', 'email'), span('box', 'read', { model }), span('box', 'check'), span('box', 'tell')] })
    expect(gaveOf(root, { email: { a: 1 }, read: { total: 5 }, check: { ok: true }, tell: { sent: true } })).toEqual([{ node: 'read', value: { total: 5 } }, { node: 'tell', value: { sent: true } }])
    expect(gaveOf(root, { email: { a: 1 }, read: {}, tell: {} })).toEqual([{ node: 'email', value: { a: 1 } }])
  })
  it('looks inside a for-each, and names the item when there is more than one', () => {
    const item = (i: number) => span('item', 'files', { item: i, children: [span('box', 'text'), span('box', 'read', { model }), span('box', 'book')] })
    const row = (i: number) => ({ index: i, nodes: { text: { t: 'x' }, read: { total: i }, book: { id: i } }, ports: {} })
    const run = (n: number) => gaveOf(span('run', 'orders', { children: [span('box', 'email'), span('loop', 'files', { count: n, children: Array.from({ length: n }, (_, i) => item(i)) })] }), { email: { a: 1 }, files: { count: n, items: Array.from({ length: n }, (_, i) => row(i)) } })
    expect(run(1)).toEqual([{ node: 'read', value: { total: 0 } }, { node: 'book', value: { id: 0 } }])
    expect(run(2).map((g) => [g.item, g.node])).toEqual([[0, 'read'], [0, 'book'], [1, 'read'], [1, 'book']])
  })
})
