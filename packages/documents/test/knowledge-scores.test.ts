import { describe, expect, it } from 'vitest'
import { mean, ndcgAt, placeOf, recallAt, type RightSource } from '../src/knowledge/scores.ts'

const p = (document: string, text = '') => ({ document, text })
const doc = (document: string): RightSource => ({ document, grade: 2 })

describe('scores of one ranking', () => {
  it('right passage first, third, and missing', () => {
    const s = [doc('a')]
    const at = (...d: string[]) => { const list = d.map((x) => p(x)); return [placeOf(s, list), recallAt(s, list, 4), ndcgAt(s, list, 4)] }
    expect(at('a', 'b', 'c')).toEqual([1, 1, 1])
    expect(at('b', 'c', 'a')).toEqual([3, 1, 0.5])
    expect(at('b', 'c')).toEqual([0, 0, 0])
    expect(at()).toEqual([0, 0, 0])
  })
  it('looks at the first k only', () => {
    const list = [p('b'), p('c'), p('a')]
    expect([recallAt([doc('a')], list, 2), ndcgAt([doc('a')], list, 2)]).toEqual([0, 0])
    expect(recallAt([doc('a')], list, 3)).toBe(1)
  })
  it('a better one before a helpful one scores higher than the other way round', () => {
    const s: RightSource[] = [{ document: 'a', quote: 'The fee is 5.', grade: 2 }, { document: 'b', quote: 'Fees are paid yearly.', grade: 1 }]
    const a = p('a', 'Prices\nThe fee  is 5. More.')
    const b = p('b', 'fees are paid yearly.')
    expect(ndcgAt(s, [a, b], 4)).toBe(1)
    const other = ndcgAt(s, [b, a], 4)
    expect(other).toBeCloseTo((1 + 2 / Math.log2(3)) / (2 + 1 / Math.log2(3)), 10)
    expect(other).toBeLessThan(1)
    expect([recallAt(s, [b, a], 4), recallAt(s, [b], 4)]).toEqual([1, 0.5])
  })
  it('asks for the passage with the quote, not for any passage of the document', () => {
    const s: RightSource[] = [{ document: 'a', quote: 'the fee is 5', grade: 2 }]
    expect(placeOf(s, [p('a', 'Opening hours'), p('b', 'the fee is 5'), p('a', 'Here the fee is 5 a year')])).toBe(3)
  })
  it('counts a source once, however many passages repeat it, and never goes over 1', () => {
    const s = [doc('a'), doc('b')]
    expect(recallAt(s, [p('a'), p('a'), p('a')], 4)).toBe(0.5)
    expect(ndcgAt(s, [p('a'), p('a'), p('b')], 4)).toBeLessThan(1)
    const both: RightSource[] = [{ document: 'a', quote: 'one', grade: 2 }, { document: 'a', quote: 'two', grade: 2 }]
    expect(ndcgAt(both, [p('a', 'one two')], 4)).toBe(1)
  })
  it('a passage with several of the sentences scores by its place, like a passage with one', () => {
    const sentences = (n: number): RightSource[] => Array.from({ length: n }, (_, i) => ({ document: 'a', quote: `Sentence ${i + 1} is here.`, grade: 2 as const }))
    const all = (n: number) => p('a', sentences(n).map((s) => s.quote).join(' '))
    const wrong = p('b', 'Something else.')
    expect(ndcgAt(sentences(1), [wrong, all(1)], 2)).toBeCloseTo(1 / Math.log2(3), 10)
    expect(ndcgAt(sentences(3), [wrong, all(3)], 2)).toBeCloseTo(1 / Math.log2(3), 10)
    expect(ndcgAt(sentences(5), [wrong, all(5)], 4)).toBeCloseTo(1 / Math.log2(3), 10)
    expect(ndcgAt(sentences(5), [wrong, wrong, all(5)], 4)).toBeCloseTo(0.5, 10)
    expect(ndcgAt(sentences(5), [all(5), wrong], 4)).toBe(1)
    // the passage with more of the answer belongs first
    const s = sentences(3)
    const two = p('a', `${s[0]!.quote} ${s[1]!.quote}`)
    const one = p('a', s[2]!.quote!)
    expect(ndcgAt(s, [two, one], 4)).toBe(1)
    expect(ndcgAt(s, [one, two], 4)).toBeCloseTo((2 + 4 / Math.log2(3)) / (4 + 2 / Math.log2(3)), 10)
  })
  it('a source that was not handed over lowers the score', () => {
    const s = [doc('a'), doc('b')]
    expect(ndcgAt(s, [p('a')], 4)).toBeCloseTo(2 / (2 + 2 / Math.log2(3)), 10)
    const both: RightSource[] = [{ document: 'a', quote: 'one', grade: 2 }, { document: 'a', quote: 'two', grade: 2 }, { document: 'c', grade: 2 }]
    expect(ndcgAt(both, [p('a', 'one two'), p('b')], 2)).toBeCloseTo(4 / (4 + 2 / Math.log2(3)), 10)
  })
  it('stays at 1 where two passages hold the same sentence and the given order beats the one looked for', () => {
    const s: RightSource[] = [{ document: 'a', quote: 'one', grade: 2 }, { document: 'a', quote: 'two', grade: 2 }, { document: 'a', quote: 'three', grade: 1 }, { document: 'a', quote: 'four', grade: 1 }]
    expect(ndcgAt(s, [p('a', 'one three'), p('a', 'two four'), p('a', 'one two')], 2)).toBe(1)
  })
  it('has no mean without a question', () => {
    expect([mean([]), mean([0, 1])]).toEqual([null, 0.5])
  })
})
