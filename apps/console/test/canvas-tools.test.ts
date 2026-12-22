import { describe, expect, it } from 'vitest'
import { UndoStack } from '../web/src/history.ts'
import { boxStats } from '../web/src/canvas-stats.ts'

describe('undo stack', () => {
  const make = () => {
    const log: string[] = []
    const e = (n: string) => ({ label: n, undo: () => { log.push(`undo ${n}`) }, redo: () => { log.push(`redo ${n}`) } })
    return { log, e, s: new UndoStack() }
  }
  it('undoes and redoes in order', async () => {
    const { log, e, s } = make()
    s.push(e('a')); s.push(e('b'))
    expect(s.canUndo).toBe(true); expect(s.canRedo).toBe(false); expect(s.nextUndo).toBe('b')
    await s.undo(); await s.undo()
    expect(log).toEqual(['undo b', 'undo a'])
    expect(s.canUndo).toBe(false); expect(s.canRedo).toBe(true)
    await s.redo()
    expect(log.at(-1)).toBe('redo a')
  })
  it('a new change clears what could be redone', async () => {
    const { e, s } = make()
    s.push(e('a')); await s.undo(); s.push(e('b'))
    expect(s.canRedo).toBe(false)
  })
  it('keeps the entry when taking it back fails', async () => {
    const s = new UndoStack()
    s.push({ label: 'x', undo: () => Promise.reject(new Error('refused')), redo: () => undefined })
    expect(await s.undo()).toBe(false)
    expect(s.canUndo).toBe(true)
  })
  it('does not run two steps at once, and tells listeners', async () => {
    const s = new UndoStack()
    let release!: () => void
    s.push({ label: 'slow', undo: () => new Promise<void>((r) => { release = r }), redo: () => undefined })
    s.push({ label: 'fast', undo: () => undefined, redo: () => undefined })
    let n = 0
    s.subscribe(() => n++)
    const first = s.undo()
    expect(await s.undo()).toBe(false)
    await first
    expect(n).toBeGreaterThan(0)
    expect(s.nextUndo).toBe('slow')
    void release
  })
  it('forgets the oldest entries past its limit', () => {
    const s = new UndoStack(2)
    for (const n of ['a', 'b', 'c']) s.push({ label: n, undo: () => undefined, redo: () => undefined })
    expect(s.nextUndo).toBe('c')
  })
})

describe('box stats', () => {
  const ir = { nodes: { a: { config: { model: 'claude-sonnet-5-5' } }, b: { config: {} }, c: {} } }
  it('takes the model from the settings and adds up the hourly rows', () => {
    const s = boxStats(ir, [
      { nodeId: 'a', runs: 4, ok: 3, failed: 1, costUsd: 0.01 }, { nodeId: 'a', runs: 6, ok: 6, failed: 0, costUsd: 0.02 }, { nodeId: 'b', runs: 2, ok: 2, failed: 0, costUsd: 0 },
    ])
    expect(s.a).toMatchObject({ model: 'claude-sonnet-5-5', runs: 10, successRate: 0.9 })
    expect(s.a.costUsd).toBeCloseTo(0.03)
    expect(s.b.successRate).toBeNull()
    expect(s.c).toBeUndefined()
  })
  it('copes with nothing at all', () => expect(boxStats(undefined, undefined)).toEqual({}))
})
