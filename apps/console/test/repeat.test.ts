import { describe, expect, it } from 'vitest'
import { differingFields, repeatScore, steadyValue, type RepeatView } from '../src/repeat.ts'

const ir = { nodes: { read: { label: 'Read the order' }, check: { label: 'Check stock' }, desk: { label: 'Order desk' } } }
const run = (id: string, over: Partial<RepeatView['run']> = {}, nodes: RepeatView['nodes'] = [], reviews: RepeatView['reviews'] = [], events: RepeatView['events'] = []): RepeatView => ({
  run: { id, status: 'finished', output: { orderId: 'SO-1' }, ...over },
  nodes,
  reviews,
  events,
})
const said = (nodeId: string, kind: 'model' | 'tool' | 'http', output: unknown) => ({ type: `call.${kind}`, nodeId, data: { visit: 1, output } })
const box = (nodeId: string, startedAt: string, output: unknown, more: Partial<RepeatView['nodes'][number]> = {}) => ({ nodeId, visit: 1, status: 'ok', startedAt, output, ...more })

describe('the repeat score', () => {
  it('calls runs steady when they end, travel and answer the same, leaving out the run id and timestamps', () => {
    const views = ['run_0a1b2c3d', 'run_4e5f6a7b', 'run_8c9d0e1f'].map((id) => run(id, { output: { orderId: 'SO-1', key: `${id}:create`, at: new Date().toISOString() } }, [box('read', '1', { lines: 2, run: id }), box('check', '2', { ok: true }, { model: 'm' })]))
    const s = repeatScore(views, ir)
    expect(s).toMatchObject({ runs: 3, done: 3, pending: [], steady: true, end: { same: 3 }, path: { same: 3 } })
    expect(s.boxes.map((b) => [b.label, b.same, b.variants])).toEqual([['Read the order', 3, 1], ['Check stock', 3, 1]])
    expect(s.headline).toBe('All 3 runs ended the same way and took the same path, and every step gave the same answer each time.')
  })

  it('names the box that answered differently, the fields that changed, and that the model answered differently', () => {
    const views = [
      run('a', {}, [box('read', '1', { lines: 2 }), box('check', '2', { ok: true, why: 'in stock' }, { model: 'm' })], [], [said('check', 'model', 'in stock')]),
      run('b', {}, [box('read', '1', { lines: 2 }), box('check', '2', { ok: true, why: 'all items in stock' }, { model: 'm' })], [], [said('check', 'model', 'all items in stock')]),
      run('c', {}, [box('read', '1', { lines: 2 }), box('check', '2', { ok: true, why: 'in stock' }, { model: 'm' })], [], [said('check', 'model', 'in stock')]),
    ]
    const s = repeatScore(views, ir)
    expect(s.steady).toBe(false)
    expect(s.end.same).toBe(3)
    expect(s.boxes.find((b) => b.id === 'check')).toMatchObject({ ran: 3, same: 2, variants: 2, usesModel: true, differs: ['why'], cause: 'model' })
    expect(s.boxes.find((b) => b.id === 'read')!.cause).toBeUndefined()
    expect(s.headline).toBe('3 of 3 runs ended the same way. 1 box gave different answers on its own: Check stock (the model answered differently).')
  })

  it('groups the ends: finished with another output, waiting for a person, failed', () => {
    const views = [
      run('a', {}, [box('read', '1', {})]),
      run('b', {}, [box('read', '1', {})]),
      run('c', { status: 'waiting', output: null }, [box('read', '1', {}), box('desk', '2', undefined, { status: 'running' })], [{ nodeId: 'desk', status: 'asked' }]),
      run('d', { status: 'failed', output: null }, [box('read', '1', null, { status: 'failed', error: 'no lines' })]),
    ]
    const s = repeatScore(views, ir)
    expect(s.end.groups).toEqual([{ kind: 'finished', runs: ['a', 'b'] }, { kind: 'waiting', at: ['desk'], runs: ['c'] }, { kind: 'failed', at: 'read', error: 'no lines', runs: ['d'] }])
    // the failed run stopped at the same box, so it took the same path as the finished ones
    expect(s.path.same).toBe(3)
    // same input, nothing from outside, a different answer: the box's own code
    expect(s.headline).toBe('2 of 4 runs ended the same way, 3 of 4 took the same path. 1 box gave different answers on its own: Read the order (its code).')
    // the box that did not end in a run is not counted for it
    expect(s.boxes.find((b) => b.id === 'desk')).toBeUndefined()
  })

  it('a new number from an outside system each time is expected, and the boxes after it differ only because of it', () => {
    const views = ['run_0a1b2c3d', 'run_4e5f6a7b', 'run_8c9d0e1f'].map((id, i) => run(id, { output: { orderId: `SO-100${i}` } }, [
      box('read', '1', { lines: 2 }, { input: { text: 'PO' } }),
      box('create', '2', { orderId: `SO-100${i}` }, { input: { lines: 2 } }),
      box('mail', '3', { sent: `order SO-100${i}` }, { input: { orderId: `SO-100${i}` } }),
    ], [], [said('create', 'http', { id: `SO-100${i}` })]))
    const s = repeatScore(views, { nodes: { ...ir.nodes, create: { label: 'Create the order' }, mail: { label: 'Tell the customer' } } })
    expect(s.boxes.map((b) => [b.id, b.cause ?? 'same'])).toEqual([['read', 'same'], ['create', 'outside'], ['mail', 'before']])
    expect(s.end).toMatchObject({ same: 3, sameOutput: 1 })
    expect(s.steady).toBe(true)
    expect(s.headline).toBe('All 3 runs ended the same way and took the same path. The only differences came from outside systems that answer differently each time (Create the order), which is expected.')
  })

  it('gives no score while a run is still going', () => {
    const s = repeatScore([run('a'), run('b', { status: 'running' })], ir)
    expect(s.pending).toEqual(['b'])
    expect(s.steady).toBe(false)
    expect(s.headline).toBe('1 of 2 runs have ended.')
  })

  it('takes out only what changes by design', () => {
    expect(steadyValue({ id: 'run_0a1b2c3d/x', t: '2026-12-20T10:00:00.000Z', d: '2026-12-20', n: [1, 'run_0a1b2c3d'], w: 'stock' }, 'run_0a1b2c3d')).toEqual({ id: '<run>/x', t: '<time>', d: '2026-12-20', n: [1, '<run>'], w: 'stock' })
    // a short id is not looked for, so ordinary words stay
    expect(steadyValue('in stock', 'c')).toBe('in stock')
    expect(differingFields({ a: 1, b: [1, 2], c: { d: 'x' } }, { a: 1, b: [1, 3], c: { d: 'y' }, e: true })).toEqual(['b[1]', 'c.d', 'e'])
    expect(differingFields('x', 'y')).toEqual(['the whole answer'])
  })
})
