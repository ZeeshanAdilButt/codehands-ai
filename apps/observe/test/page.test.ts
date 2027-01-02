import { describe, expect, it } from 'vitest'
import { marks, rowsOf } from '../page/tree.ts'
import { readable, stateOf, time } from '../page/words.ts'
import type { Span } from '../src/store.ts'

const span = (id: string, parentId: string | null): Span => ({ id, parentId, name: id, kind: 'step', status: 'ok', startedAt: 0, endedAt: 1, provider: null, model: null, tokensIn: null, tokensOut: null, costUsd: null, error: null, input: null, output: null, metadata: null })
const shape = (spans: Span[], closed: string[] = []) => rowsOf(spans, new Set(closed), 5).map((r) => `${r.depth}${r.span.id}`)

describe('the steps of a run', () => {
  it('stand under their parents', () => expect(shape([span('a', null), span('b', 'a'), span('c', 'b'), span('d', 'a')])).toEqual(['0a', '1b', '2c', '1d']))
  it('are hidden when their parent is closed', () => expect(shape([span('a', null), span('b', 'a'), span('c', 'b'), span('d', 'a')], ['b'])).toEqual(['0a', '1b', '1d']))
  it('are all shown when a parent is missing or two name each other', () => expect(shape([span('a', 'gone'), span('b', 'c'), span('c', 'b'), span('d', 'd')]).map((s) => s.slice(1)).sort()).toEqual(['a', 'b', 'c', 'd']))
})
it('marks are round and reach past the end', () => {
  expect(marks(3900)).toEqual([0, 1000, 2000, 3000, 4000])
  for (const ms of [0, 1, 7, 999, 61_234, 86_400_000]) { const m = marks(ms); expect(m.at(-1)).toBeGreaterThanOrEqual(ms); expect(m.length).toBeLessThanOrEqual(6) }
})
it('times, states and texts are words a person reads', () => {
  expect([time(740), time(3900), time(59_999), time(3_700_000)]).toEqual(['0.74s', '3.90s', '1m 0s', '1h 1m'])
  expect(stateOf({ status: 'running', updatedAt: 0 }, 4_000_000)[1]).toBe('Never finished')
  expect(readable([{ role: 'user', content: 'hi' }])).toBe('user: hi')
  expect(readable({ a: 1 })).toBe('{\n  "a": 1\n}')
})
