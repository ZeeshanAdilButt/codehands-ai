/** The span tree of a run, from written records: every shape the run page has to draw. No database, no clock. */
import { describe, expect, it } from 'vitest'
import { buildTrace, countSpans, cutTrace, traceChildren, traceGraph, traceTotals, type Span, type TraceBox, type TraceEvent, type TraceInput, type WorkflowIR } from '@ap/core'

const T0 = Date.parse('2026-01-05T10:00:00.000Z')
const t = (ms: number) => new Date(T0 + ms).toISOString()
/** Events in order: each gets the next sequence number. */
const log = (...es: [ms: number, type: string, nodeId: string | null, data?: TraceEvent['data']][]): TraceEvent[] => es.map(([ms, type, nodeId, data], i) => ({ seq: i + 1, type, nodeId, ts: t(ms), data: data ?? {} }))
const box = (nodeId: string, visit: number, from: number, to: number | null, o: Partial<TraceBox> = {}): TraceBox => ({ nodeId, visit, attempt: 1, status: to === null ? 'running' : 'ok', port: 'default', startedAt: t(from), finishedAt: to === null ? null : t(to), ms: to === null ? null : to - from, ...o })
const trace = (o: Partial<TraceInput> & { status?: string; end?: number | null; error?: string } = {}): Span => {
  const { status = 'finished', end = 1000, error, ...rest } = o
  return buildTrace({ run: { id: 'r', workflow: 'orders', status, error, createdAt: t(0), startedAt: t(0), finishedAt: end === null ? null : t(end) }, boxes: [], reviews: [], events: [], now: T0 + 5000, ...rest })
}
const graph = (nodes: Record<string, string>, edges: [string, string, string][]) =>
  traceGraph({ nodes: Object.fromEntries(Object.entries(nodes).map(([id, use]) => [id, { use, ...(use === 'flow/for-each' ? { over: '$.trigger.items' } : {}) }])), edges: edges.map(([from, port, to]) => ({ from, port, to })) } as unknown as WorkflowIR)
/** One line per span, indented: the shape at a glance. */
const lines = (s: Span, depth = 0): string[] => [`${'  '.repeat(depth)}${s.kind} ${s.kind === 'item' ? s.item : s.name}${s.state === 'ok' ? '' : ` ${s.state}`} ${Date.parse(s.start) - T0}+${s.ms}`, ...s.children.flatMap((c) => lines(c, depth + 1))]
const find = (s: Span, id: string): Span => {
  const all = (x: Span): Span[] => [x, ...x.children.flatMap(all)]
  const hit = all(s).find((x) => x.id === id)
  if (!hit) throw new Error(`no span ${id} in\n${lines(s).join('\n')}`)
  return hit
}

describe('boxes and calls', () => {
  it('a call ends when its event was written and began its length before that', () => {
    const root = trace({
      boxes: [box('read', 1, 0, 900, { costUsd: 0.02, tokensIn: 10, tokensOut: 5, model: 'small' })],
      events: log([0, 'node.started', 'read', { visit: 1 }], [700, 'call.model', 'read', { visit: 1, attempt: 1, name: 'generate', model: 'small', ms: 600, costUsd: 0.02, tokensIn: 10, tokensOut: 5 }], [800, 'call.http', 'read', { visit: 1, name: 'shop', ms: 50, error: 'refused' }], [900, 'node.finished', 'read', { visit: 1 }]),
    })
    expect(lines(root)).toEqual(['run orders 0+1000', '  box read 0+900', '    model small 100+600', '    http shop failed 750+50'])
    expect(root.costUsd).toBeCloseTo(0.02)
    expect(find(root, 'call:2')).toMatchObject({ seq: 2, node: 'read', visit: 1, tokensIn: 10, slowest: true })
  })

  it('a call that says it took longer than its box is kept inside the box', () => {
    const root = trace({ boxes: [box('read', 1, 100, 200)], events: log([100, 'node.started', 'read', { visit: 1 }], [150, 'call.model', 'read', { visit: 1, ms: 9000 }], [200, 'node.finished', 'read', { visit: 1 }]) })
    expect(find(root, 'call:2')).toMatchObject({ start: t(100), ms: 50 })
  })

  it('the time before a worker took the run is a wait of its own', () => {
    const root = buildTrace({ run: { id: 'r', workflow: 'orders', status: 'finished', createdAt: t(0), startedAt: t(3000), finishedAt: t(4000) }, boxes: [box('a', 1, 3000, 4000)], reviews: [], events: [], now: T0 + 9000 })
    expect(lines(root)).toEqual(['run orders 0+4000', '  queue queue 0+3000', '  box a 3000+1000'])
    expect(root).toMatchObject({ waitMs: 3000, workMs: 1000 })
  })

  it('a run whose recorded data was deleted still has its boxes and their times', () => {
    const root = trace({ boxes: [box('a', 1, 0, 300, { costUsd: 1 }), box('a', 2, 300, 500)], events: log([0, 'node.started', 'a'], [200, 'call.model', 'a'], [300, 'node.finished', 'a'], [300, 'node.started', 'a'], [500, 'node.finished', 'a']) })
    expect(lines(root).filter((x) => x.includes('box'))).toEqual(['  box a 0+300', '  box a 300+200'])
    expect(root.costUsd).toBe(1)
  })
})

describe('tries', () => {
  const events = log(
    [0, 'node.started', 'send', { visit: 1 }], [80, 'call.http', 'send', { visit: 1, attempt: 1, ms: 50, name: 'erp', error: 'down' }], [100, 'node.retried', 'send', { visit: 1, attempt: 1, error: 'down' }],
    [250, 'call.http', 'send', { visit: 1, attempt: 2, ms: 100, name: 'erp' }], [300, 'node.finished', 'send', { visit: 1 }],
  )
  it('each try is a row with its own calls, and one try alone is not shown', () => {
    const root = trace({ boxes: [box('send', 1, 0, 300, { attempt: 2 }), box('next', 1, 300, 400)], events })
    expect(lines(root)).toEqual(['run orders 0+1000', '  box send 0+300', '    try send failed 0+100', '      http erp failed 30+50', '    try send 100+200', '      http erp 150+100', '  box next 300+100'])
    expect(find(root, 'try:send:1:1').error).toBe('down')
    expect(traceTotals(root)).toMatchObject({ retries: 1, failed: 0, boxes: 2, calls: 2 })
  })

  it('counts the tries of a failed box from its events: older runs kept 1 for it', () => {
    const root = trace({ status: 'failed', end: 300, boxes: [box('send', 1, 0, 300, { status: 'failed', error: 'down' })], events: log([0, 'node.started', 'send', { visit: 1 }], [100, 'node.retried', 'send', { visit: 1, attempt: 1, error: 'down' }], [200, 'node.retried', 'send', { visit: 1, attempt: 2, error: 'down' }], [300, 'node.failed', 'send', { visit: 1, error: 'down' }]) })
    expect(root.children[0]).toMatchObject({ attempt: 3, state: 'failed' })
    expect(traceTotals(root).retries).toBe(2)
  })

  it('the pause before a later try is waiting, not work', () => {
    const paused = log([0, 'node.started', 'send', { visit: 1 }], [100, 'node.retry_scheduled', 'send', { visit: 1, attempt: 1, error: 'down', at: t(600_100) }])
    const open = trace({ status: 'queued', end: null, boxes: [box('send', 1, 0, null, { status: 'retrying', error: 'down' })], events: paused })
    expect(lines(open)).toEqual(['run orders waiting 0+5000', '  box send waiting 0+5000', '    try send failed 0+100', '    pause send waiting 100+4900'])
    expect(open).toMatchObject({ waitMs: 4900, workMs: 100, end: null })

    const done = trace({ end: 600_300, boxes: [box('send', 1, 0, 600_300, { attempt: 2 })], events: [...paused, { seq: 9, type: 'node.finished', nodeId: 'send', ts: t(600_300), data: { visit: 1 } }], now: T0 + 700_000 })
    expect(lines(done).slice(1)).toEqual(['  box send 0+600300', '    try send failed 0+100', '    pause send 100+600000', '    try send 600100+200'])
    expect(done).toMatchObject({ waitMs: 600_000, workMs: 300 })
  })

  it('a box that failed for good shows its last try as failed with the reason', () => {
    const root = trace({ status: 'failed', error: 'box "send" failed: still down', boxes: [box('send', 1, 0, 300, { attempt: 2, status: 'failed', error: 'still down' })], events: [...events.slice(0, 4), { seq: 5, type: 'node.failed', nodeId: 'send', ts: t(300), data: { visit: 1, error: 'still down' } }] })
    expect(find(root, 'try:send:1:2')).toMatchObject({ state: 'failed', error: 'still down' })
    expect(root).toMatchObject({ state: 'failed', error: 'box "send" failed: still down' })
  })
})

describe('a wait for a person', () => {
  const asked = log([0, 'node.started', 'check', { visit: 1 }], [10, 'review.asked', 'check', { visit: 1, reviewId: 'rev_r_check_1' }])
  it('is drawn from the question to the answer, and the time until a worker went on is a wait too', () => {
    const root = trace({
      end: 3_605_100, boxes: [box('check', 1, 0, 3_605_100, { ms: 5, port: 'approved' })], events: [...asked, { seq: 3, type: 'review.answered', nodeId: 'check', ts: t(3_605_010), data: { visit: 1 } }, { seq: 4, type: 'node.finished', nodeId: 'check', ts: t(3_605_100), data: { visit: 1 } }],
      reviews: [{ id: 'rev_r_check_1', nodeId: 'check', status: 'answered', askedAt: t(10), answeredAt: t(3_600_010), answeredBy: 'ana@shop.test', decision: 'approved' }], now: T0 + 4_000_000,
    })
    expect(lines(root).slice(1)).toEqual(['  box check 0+3605100', '    person check 10+3600000', '    queue queue 3600010+5000'])
    expect(find(root, 'person:rev_r_check_1')).toMatchObject({ by: 'ana@shop.test', decision: 'approved', reviewId: 'rev_r_check_1' })
    expect(find(root, 'box:check:1')).toMatchObject({ exit: 'approved', waitMs: 3_605_000, workMs: 100 })
    expect(traceTotals(root).personMs).toBe(3_600_000)
  })

  it('is open while nobody has answered', () => {
    const root = trace({ status: 'waiting', end: null, boxes: [box('check', 1, 0, null)], events: asked, reviews: [{ id: 'rev_r_check_1', nodeId: 'check', status: 'asked', askedAt: t(10) }] })
    expect(lines(root)).toEqual(['run orders waiting 0+5000', '  box check waiting 0+5000', '    person check waiting 10+4990'])
  })

  it('a cancelled run leaves nothing open', () => {
    const root = trace({ status: 'cancelled', end: 2000, boxes: [box('check', 1, 0, null)], events: asked, reviews: [{ id: 'rev_r_check_1', nodeId: 'check', status: 'cancelled', askedAt: t(10) }] })
    expect(lines(root)).toEqual(['run orders cancelled 0+2000', '  box check cancelled 0+2000', '    person check cancelled 10+1990'])
  })
})

describe('a for-each', () => {
  const g = graph({ start: 'triggers/manual', lines: 'flow/for-each', look: 'code/look', save: 'code/save', end: 'code/end' }, [['start', 'default', 'lines'], ['lines', 'default', 'look'], ['look', 'found', 'save'], ['lines', 'done', 'end']])

  it('is one row with an item for each thing in its list, also when an item skips a box', () => {
    const root = trace({
      graph: g,
      boxes: [box('look', 1, 10, 100, { port: 'found' }), box('save', 1, 100, 150, { costUsd: 0.5 }), box('look', 2, 150, 200, { port: 'missing' }), box('look', 3, 200, 300, { port: 'found' }), box('save', 2, 300, 400), box('end', 1, 400, 500)],
      events: log([5, 'node.started', 'lines', { count: 3 }], [10, 'node.started', 'look', { visit: 1 }], [100, 'node.started', 'save', { visit: 1 }], [150, 'node.started', 'look', { visit: 2 }], [200, 'node.started', 'look', { visit: 3 }], [300, 'node.started', 'save', { visit: 2 }], [400, 'node.finished', 'lines', { visit: 1, count: 3 }], [400, 'node.started', 'end', { visit: 1 }]),
    })
    expect(lines(root)).toEqual([
      'run orders 0+1000', '  loop lines 5+395',
      '    item 0 10+140', '      box look 10+90', '      box save 100+50',
      '    item 1 150+50', '      box look 150+50',
      '    item 2 200+200', '      box look 200+100', '      box save 300+100',
      '  box end 400+100',
    ])
    expect(find(root, 'loop:lines:1')).toMatchObject({ count: 3, costUsd: 0.5 })
  })

  it('items that run at once overlap, and each keeps its own boxes whatever finished first', () => {
    const root = trace({
      graph: g,
      boxes: [box('look', 2, 10, 50, { port: 'found' }), box('look', 1, 11, 200, { port: 'found' }), box('save', 2, 50, 90), box('save', 1, 200, 240)],
      events: log([5, 'node.started', 'lines', { count: 2, parallel: 2 }], [10, 'node.started', 'look', { visit: 2 }], [11, 'node.started', 'look', { visit: 1 }], [50, 'node.started', 'save', { visit: 2 }], [200, 'node.started', 'save', { visit: 1 }], [240, 'node.finished', 'lines', { visit: 1 }]),
    })
    expect(lines(root).slice(2)).toEqual(['    item 0 11+229', '      box look 11+189', '      box save 200+40', '    item 1 10+80', '      box look 10+40', '      box save 50+40'])
    expect(find(root, 'item:lines:1:0').slowest).toBe(true)
    expect(find(root, 'item:lines:1:1').slowest).toBeUndefined()
  })

  it('the item that failed says so, and a box that was skipped after failing does not end the run', () => {
    const skip = trace({
      graph: g, boxes: [box('look', 1, 0, 50, { status: 'failed', error: 'no such line', port: null }), box('look', 2, 50, 90, { port: 'missing' })],
      events: log([0, 'node.started', 'lines', { count: 2 }], [0, 'node.started', 'look', { visit: 1 }], [50, 'node.failed', 'look', { visit: 1, error: 'no such line' }], [50, 'node.started', 'look', { visit: 2 }], [90, 'node.finished', 'lines', { visit: 1 }]),
    })
    expect(lines(skip).slice(1)).toEqual(['  loop lines 0+90', '    item 0 failed 0+50', '      box look failed 0+50', '    item 1 50+40', '      box look 50+40'])
    const stop = trace({ graph: g, status: 'failed', end: 60, error: 'box "look" failed: no such line', boxes: [box('look', 1, 0, 50, { status: 'failed', error: 'no such line' })], events: log([0, 'node.started', 'lines', { count: 9 }], [0, 'node.started', 'look', { visit: 1 }]) })
    expect(find(stop, 'loop:lines:1')).toMatchObject({ state: 'failed', error: 'no such line', count: 9 })
  })

  it('the same for-each run twice is two rows, each with its own items', () => {
    const root = trace({
      graph: g, boxes: [box('look', 1, 0, 10, { port: 'missing' }), box('look', 2, 20, 30, { port: 'missing' }), box('look', 3, 30, 40, { port: 'missing' })],
      events: log([0, 'node.started', 'lines', { count: 1 }], [0, 'node.started', 'look', { visit: 1 }], [10, 'node.finished', 'lines', { visit: 1 }], [20, 'node.started', 'lines', { count: 2 }], [20, 'node.started', 'look', { visit: 2 }], [30, 'node.started', 'look', { visit: 3 }], [40, 'node.finished', 'lines', { visit: 2 }]),
    })
    expect(lines(root).filter((x) => /loop|item/.test(x))).toEqual(['  loop lines 0+10', '    item 0 0+10', '  loop lines 20+20', '    item 0 20+10', '    item 1 30+10'])
  })
})

describe('replays and runs that go on', () => {
  it('an answer from the record took no time now, and says how long the real one took', () => {
    const root = trace({ boxes: [box('read', 1, 0, 20)], events: log([0, 'node.started', 'read', { visit: 1 }], [10, 'call.model', 'read', { visit: 1, model: 'm', ms: 4000, replayed: true }], [12, 'review.answered', 'read', { visit: 1 }], [20, 'node.finished', 'read', { visit: 1 }]) })
    expect(find(root, 'call:2')).toMatchObject({ ms: 0, start: t(10), replayed: true, recordedMs: 4000 })
    expect(find(root, 'person:3')).toMatchObject({ ms: 0, replayed: true })
    expect(root.waitMs).toBe(0)
  })

  it('open spans have no end and are measured to now', () => {
    const root = trace({ status: 'running', end: null, boxes: [box('a', 1, 0, 100)], events: log([0, 'node.started', 'a', { visit: 1 }], [100, 'node.finished', 'a', { visit: 1 }], [100, 'node.started', 'b', { visit: 1 }]) })
    // the row of b is not there yet: its start event is enough
    expect(lines(root)).toEqual(['run orders running 0+5000', '  box a 0+100', '  box b running 100+4900'])
    expect(find(root, 'box:b:1').end).toBeNull()
  })

  it('a memory or progress event without a visit goes to the box that was working then', () => {
    const root = trace({ boxes: [box('a', 1, 0, 100), box('a', 2, 100, 200)], events: log([0, 'node.started', 'a', { visit: 1 }], [100, 'node.finished', 'a', { visit: 1 }], [101, 'node.started', 'a', { visit: 2 }], [150, 'memory.used', 'a', { text: '2' }], [160, 'budget.exceeded', null, { text: 'too much' }]) })
    expect(find(root, 'box:a:2').notes).toEqual([{ seq: 4, type: 'memory.used', at: t(150), text: '2' }])
    expect(root.notes).toMatchObject([{ type: 'budget.exceeded', text: 'too much' }])
  })
})

describe('a run with thousands of events', () => {
  const n = 3000
  const boxes: TraceBox[] = []
  const events: TraceEvent[] = [{ seq: 1, type: 'node.started', nodeId: 'lines', ts: t(0), data: { count: n } }]
  for (let i = 0; i < n; i++) {
    const bad = i === 2500
    boxes.push(box('look', i + 1, i * 10, i * 10 + (i === 2000 ? 9 : 5), { port: 'missing', ...(bad ? { status: 'failed', error: 'odd one' } : {}) }))
    events.push({ seq: events.length + 1, type: 'node.started', nodeId: 'look', ts: t(i * 10), data: { visit: i + 1 } })
    for (let k = 0; k < 3; k++) events.push({ seq: events.length + 1, type: 'call.http', nodeId: 'look', ts: t(i * 10 + 2), data: { visit: i + 1, ms: 1, name: 'shop' } })
    if (i === 2000) events.push({ seq: events.length + 1, type: 'node.finished', nodeId: 'look', ts: t(i * 10 + 9), data: { visit: i + 1 } })
  }
  const g = graph({ lines: 'flow/for-each', look: 'code/look' }, [['lines', 'default', 'look']])
  const root = trace({ graph: g, end: n * 10, boxes, events, now: T0 + n * 10 })
  const all = countSpans(root)

  it('is built whole, and the answer is cut to a size a page can hold', () => {
    expect(all).toBe(1 + 1 + n + n + 3 * n)
    const cut = cutTrace(root, 1000)
    expect(countSpans(cut)).toBeLessThanOrEqual(1000)
    const loop = cut.children[0]!
    expect(loop.hidden).toBe(n - loop.children.length)
    // the one that failed and the slowest one are there although they are far down the list
    expect(loop.children.map((c) => c.item)).toEqual(expect.arrayContaining([0, 1, 2000, 2500]))
    expect(loop.children.find((c) => c.item === 2500)).toMatchObject({ pos: 2500, state: 'failed' })
    expect(loop.children.find((c) => c.item === 2500)!.children[0]).toMatchObject({ node: 'look', state: 'failed' })
    // the tree it was cut from is not changed
    expect(countSpans(root)).toBe(all)
    expect(cutTrace(root, all)).toBe(root)
  })

  it('what was left out is read a page at a time', () => {
    const page = traceChildren(root, 'loop:lines:1', 1200, 50, 1000)!
    expect(page.total).toBe(n)
    expect(page.children.map((c) => c.item)).toEqual(Array.from({ length: 50 }, (_, i) => 1200 + i))
    expect(page.children[0]!.children[0]!.children).toHaveLength(3)
    expect(traceChildren(root, 'no-such', 0, 10, 100)).toBeUndefined()
  })
})
