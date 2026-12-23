import { describe, it, expect } from 'vitest'
import { scoreOutput, type FieldRule } from '@ap/services'

/** The field rules of a test set, on values alone. */

const score = (e: unknown, a: unknown, rules: FieldRule[]) => scoreOutput(e, a, rules).score

describe('with no rules', () => {
  it('scores exactly as before', () => {
    const e = { a: 'x', list: [1, 2] }
    const plain = { score: 0, matched: 0, total: 4, misses: ['a', 'list.length', 'list[0]', 'list[1]'] }
    expect(scoreOutput(e, { a: 'X', list: [2] })).toEqual(plain)
    expect(scoreOutput(e, { a: 'X', list: [2] }, [])).toEqual(plain)
    expect(scoreOutput({ list: [] }, { list: [] }, [])).toEqual({ score: 1, matched: 0, total: 0, misses: [] })
  })
})

describe('field rules', () => {
  it('ignores a field or a whole branch', () => {
    const e = { id: 'a1', total: 5, meta: { at: 'monday', by: 'x' } }
    const rules: FieldRule[] = [{ path: 'id', type: 'ignore' }, { path: 'meta', type: 'ignore' }]
    expect(scoreOutput(e, { id: 'zz', total: 5 }, rules)).toMatchObject({ score: 1, total: 1, misses: [] })
    expect(score(e, { id: 'zz', total: 6 }, rules)).toBe(0)
  })

  it('does not pass a case whose every field is ignored', () => {
    const r = scoreOutput({ id: 'a1' }, { id: 'a1' }, [{ path: 'id', type: 'ignore' }])
    expect(r.score).toBe(0)
    expect(r.misses).toHaveLength(1)
    expect(r.reasons![r.misses[0]]).toMatch(/ignore/)
    // an expected empty list is still a check, so ignoring the rest leaves something to pass on
    expect(score({ id: 'a1', items: [] }, { id: 'b', items: [] }, [{ path: 'id', type: 'ignore' }])).toBe(1)
  })

  it('allows a number within a tolerance, including its edge', () => {
    const rules: FieldRule[] = [{ path: 'total', type: 'number', tolerance: 0.1 }]
    expect(score({ total: 10.2 }, { total: 10.3 }, rules)).toBe(1)
    expect(score({ total: 10.2 }, { total: 10.1 }, rules)).toBe(1)
    const far = scoreOutput({ total: 10.2 }, { total: 10.31 }, rules)
    expect(far).toMatchObject({ score: 0, misses: ['total'] })
    expect(far.reasons!.total).toContain('0.1')
    expect(score({ total: 10.2 }, { total: '10.2' }, rules)).toBe(0)
    expect(score({ total: 10.2 }, {}, rules)).toBe(0)
    expect(score({ total: 5 }, { total: 5 }, [{ path: 'total', type: 'number', tolerance: 0 }])).toBe(1)
  })

  it('compares text ignoring case and spaces', () => {
    const rules: FieldRule[] = [{ path: 'city', type: 'text' }]
    expect(score({ city: 'New York' }, { city: '  new   york ' }, rules)).toBe(1)
    expect(score({ city: 'New York' }, { city: 'NEWYORK' }, rules)).toBe(1)
    expect(score({ city: 'New York' }, { city: 'Boston' }, rules)).toBe(0)
    expect(score({ city: 'New York' }, { city: null }, rules)).toBe(0)
  })

  it('passes text that contains the expected words', () => {
    const rules: FieldRule[] = [{ path: 'reply', type: 'contains' }]
    expect(score({ reply: 'refund you' }, { reply: 'We will Refund\n you today' }, rules)).toBe(1)
    expect(score({ reply: 'refund' }, { reply: 'no money back' }, rules)).toBe(0)
    expect(score({ reply: '' }, { reply: 'anything at all' }, rules)).toBe(0)
    expect(score({ reply: '' }, { reply: '' }, rules)).toBe(1)
  })

  it('takes a list in any order', () => {
    const rules: FieldRule[] = [{ path: 'lines', type: 'unordered' }]
    const e = { lines: [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 2 }] }
    expect(score(e, { lines: [{ sku: 'B', qty: 2 }, { sku: 'A', qty: 1 }] }, rules)).toBe(1)
    expect(score(e, { lines: [{ sku: 'B', qty: 2 }, { sku: 'A', qty: 1 }] }, [])).toBeLessThan(1)
    const wrong = scoreOutput(e, { lines: [{ sku: 'B', qty: 2 }, { sku: 'A', qty: 9 }] }, rules)
    expect(wrong.score).toBe(0.75)
    expect(wrong.misses).toEqual(['lines[0]'])
    // the reason carries the values, so the whole item need not be read to find them
    expect(wrong.reasons!['lines[0]']).toContain('qty (expected 1, got 9)')
    expect(scoreOutput({ l: ['a'] }, { l: ['b'] }, [{ path: 'l', type: 'unordered' }]).reasons!['l[0]']).toContain('(expected "a", got "b")')
    // the same item twice is not the same as each once
    expect(score({ l: ['a', 'a', 'b'] }, { l: ['a', 'b', 'b'] }, [{ path: 'l', type: 'unordered' }])).toBeLessThan(1)
    expect(scoreOutput({ l: ['a'] }, { l: ['b', 'a'] }, [{ path: 'l', type: 'unordered' }]).misses).toEqual(['l.length'])
    expect(score({ l: ['a'] }, { l: 'a' }, [{ path: 'l', type: 'unordered' }])).toBe(0)
  })

  it('applies a rule to every item of a list, and finds the pairing that fits them all', () => {
    const rules: FieldRule[] = [{ path: 'n', type: 'unordered' }, { path: 'n[*]', type: 'number', tolerance: 1 }]
    // taking the first fit would give 11 the 10 and leave the expected 10 with the 12
    expect(score({ n: [11, 10] }, { n: [10, 12] }, rules)).toBe(1)
    expect(score({ l: [{ q: 1 }, { q: 2 }] }, { l: [{ q: 1.4 }, { q: 2.4 }] }, [{ path: 'l[*].q', type: 'number', tolerance: 0.5 }])).toBe(1)
  })

  it('falls back to an exact comparison where the rule does not fit the expected value', () => {
    expect(score({ a: 'x' }, { a: 'x' }, [{ path: 'a', type: 'number', tolerance: 1 }])).toBe(1)
    expect(score({ a: 'x' }, { a: 'y' }, [{ path: 'a', type: 'number', tolerance: 1 }])).toBe(0)
    expect(score({ a: 1 }, { a: 1 }, [{ path: 'a', type: 'contains' }])).toBe(1)
    expect(score({ a: { b: 1 } }, { a: { b: 2 } }, [{ path: 'a', type: 'unordered' }])).toBe(0)
  })

  it('asks the judge only through the answer it is given', () => {
    const rules: FieldRule[] = [{ path: 'reply', type: 'judge', judgeId: 'j1' }]
    expect(scoreOutput({ reply: 'sorry' }, { reply: 'sorry' }, rules).score).toBe(1)
    expect(scoreOutput({ reply: 'sorry' }, { reply: 'we apologise' }, rules, { reply: { pass: true, reason: '' } }).score).toBe(1)
    const no = scoreOutput({ reply: 'sorry' }, { reply: 'go away' }, rules, { reply: { pass: false, reason: 'the judge said no: rude' } })
    expect(no).toMatchObject({ score: 0, misses: ['reply'], reasons: { reply: 'the judge said no: rude' } })
    expect(scoreOutput({ reply: 'sorry' }, { reply: '' }, rules).score).toBe(0)
  })
})
