import { describe, expect, it } from 'vitest'
import { better, sorting, verdict, type Compared, type Scored } from '../web/src/compare-words.ts'
import { costOf, sortWork } from '../web/src/knowledge.ts'

/** Questions with a document are the first `places.length - open`. */
const way = (places: number[], o: Partial<Scored> = {}): Scored => ({ chunk: { by: 'headings', size: 1200, overlap: 0 }, methods: ['keyword'], rerank: null, context: false, current: false, passages: 9, right: places.filter(Boolean).length, answerable: 0, unanswerable: 0, recall: null, ndcg: null, silent: null, reach: null, places, reachable: places, ...o })
const compared = (ways: Scored[], open = 0): Compared => ({ warnings: [], ways, questions: ways[0]!.places.map((_, i, all) => ({ id: i, question: `q${i}`, documents: i < all.length - open ? ['d'] : [], quotes: [] })) })
const many = (right: number, n = 20) => Array.from({ length: n }, (_, i) => (i < right ? 1 : 0))

describe('which way to search is better, in words', () => {
  it('names a way that got at least two more right, and the questions it lost', () => {
    const r = compared([way([0, ...many(10, 19)], { current: true }), way([1, ...many(9, 19).map((x, i) => (i > 15 ? 1 : x))], { methods: ['keyword', 'meaning'] })])
    expect(better(r)).toBe(r.ways[1])
    expect(verdict(r)).toEqual(['"By heading, searched by words + meaning" did better: 13 of 20 questions right, and what is in use now 10. It got 1 question wrong that is right now.'])
  })
  it('calls one question more no winner, and few questions a hint', () => {
    const r = compared([way(many(3, 5), { current: true }), way(many(4, 5))])
    expect(better(r)).toBeUndefined()
    expect(verdict(r)).toEqual([expect.stringMatching(/^No way is clearly better\. .*3 of 5/), expect.stringMatching(/^5 questions are few/)])
    expect(verdict(compared([way(many(4, 5), { current: true }), way(many(4, 5))]))[0]).toMatch(/^No other way did better/)
  })
  it('says what a better way costs: an answer where there is none', () => {
    const r = compared([way([...many(5, 18), 1, 1], { current: true }), way([...many(12, 18), 0, 1])], 2)
    expect(verdict(r)[1]).toMatch(/^It also gives passages for 1 question that no document answers/)
  })
  it('takes the free way when a paid one is only as good', () => {
    const r = compared([way(many(5), { current: true }), way(many(9), { methods: ['meaning'] }), way(many(9), { rerank: 'm' })])
    expect(better(r)!.rerank).toBeNull()
  })
})

describe('whether sorting again could help, in words', () => {
  it('counts what it could reach, and says what it cannot', () => {
    const r = compared([way([1, 0, 0, 0, 0], { current: true, reachable: [1, 7, 0, 0, 0] })], 1)
    expect(sorting(r)).toEqual([
      'A model that sorts the passages again could help with at most 2 of 5 questions: for 1 the right passage is found, but too far down, and for 1 passages are given although no document answers. Whether it does, only a try can tell.',
      expect.stringMatching(/^For 2 questions the right passage is not found at all/),
    ])
  })
  it('says when it cannot help at all', () => {
    expect(sorting(compared([way([1, 1], { current: true })]))).toEqual([expect.stringMatching(/^Everything is right already/)])
    expect(sorting(compared([way([1, 0], { current: true })]))[0]).toMatch(/cannot help/)
  })
  it('compares one that was asked with the same search without it', () => {
    const r = compared([way(many(9), { methods: ['meaning'] }), way(many(5)), way(many(8), { rerank: 'm', current: true })])
    expect(sorting(r)[0]).toBe('Sorting again by m helps here: 3 questions became right and 0 wrong.')
    expect(sorting(compared([way(many(5), { current: true }), way(many(6), { rerank: 'm' })]))[0]).toMatch(/no clear difference: 1 question became right/)
    expect(sorting(compared([way(many(5), { current: true }), way(many(2), { rerank: 'm' })]))[0]).toMatch(/makes it worse/)
  })
})

it('a price is told before a model is asked', () => {
  const w = sortWork([{ enabled: true, characters: 40_000, passages: 40 }, { enabled: false, characters: 9e9, passages: 1 }], 10)
  expect(w).toEqual({ calls: 10, tokensIn: 82_500, tokensOut: 2_600 })
  expect(costOf(w, { inputPerMTok: 1, outputPerMTok: 5 })).toBeCloseTo(0.0955, 6)
  expect(costOf(w)).toBeUndefined()
  expect(sortWork([]).tokensIn).toBe(300)
})
