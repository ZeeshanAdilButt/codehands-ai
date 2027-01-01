import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MemoryDocuments, createPgliteDatabase, migrate } from '@ap/adapters'
import { KnowledgeStore, MOST_BENCH_RUNS, PureJsReader, applyDocumentMigrations, type BenchSettings, type Embedder } from '@ap/documents'
import type { DatabaseRoot, Model, ModelRequest } from '@ap/ports'

/**
 * A made-up bank with three documents. The words that are searched (the others are too common):
 *
 *   cut by heading, four passages, in this order:
 *     card#1  card, fee, 5, euro, month
 *     card#2  card, limit, 2000, euro
 *     hours   hour, open, 9, 5
 *     loan    loan, fee, 9, euro, month
 *   not cut, three passages: card (card, fee, 5, euro, month, limit, 2000), hours, loan
 *
 * Six questions, with what answers each:
 *   1  fee month           the loan document
 *   2  card fee            the sentence "The card fee is 5 euro a month."
 *   3  card limit euro     the sentence "The card limit is 2000 euro."
 *   4  weather tomorrow    nothing
 *   5  open 9              the hours document
 *   6  euro exchange rate  nothing
 *
 * Side A: cut by heading, plain share of words, at least 0.5, one passage.
 *   1  card#1 and loan both have 2 of 2 words, card#1 stands first and is the one passage: the loan is not handed over
 *   2  card#1 (2 of 2)       right, place 1
 *   3  card#2 (3 of 3)       right, place 1
 *   4  nothing               right
 *   5  hours (2 of 2)        right, place 1
 *   6  euro is 1 of 3 words, below 0.5: nothing, right
 *   Of the 4 questions with an answer 3 are found: recall 3/4, MRR 3/4, nDCG 3/4. 2 of 6 got nothing.
 *
 * Side B: not cut, plain share of words, at least 0.3, two passages.
 *   1  card then loan (both 2 of 2): the loan is in place 2
 *   2  card (2 of 2), loan (1 of 2)            place 1
 *   3  card (3 of 3), loan (1 of 3 = 0.33)     place 1
 *   4  nothing               right
 *   5  hours (2 of 2), loan (1 of 2)           place 1
 *   6  card and loan have 1 of 3 = 0.33: two passages where nothing is right
 *   Recall 4/4. MRR (1/2 + 1 + 1 + 1) / 4 = 0.875. nDCG (1/log2(3) + 1 + 1 + 1) / 4. 1 of 6 got nothing, 1 of the 2 without an answer.
 */
const T = 't1'
const CARD = '# Card\n\n## Fee\n\nThe card fee is 5 euro a month.\n\n## Limit\n\nThe card limit is 2000 euro.'
const A: BenchSettings = { search: { methods: ['terms'], take: 1, least: 0.5 } }
const B: BenchSettings = { chunk: { by: 'document' }, search: { methods: ['terms'], take: 2, least: 0.3 } }

let root: DatabaseRoot
let k: KnowledgeStore
let embedded: string[][] = []
/** Stands in for an embedding model: a text is about fees, limits or opening, and ten tokens long. */
const embedder: Embedder = { embed: async (_c, texts) => { embedded.push(texts); return { vectors: texts.map((t) => [/fee/i.test(t) ? 1 : 0, /limit/i.test(t) ? 1 : 0, /open/i.test(t) ? 1 : 0, 0.1]), tokens: texts.length * 10 } } }
let asked: ModelRequest[] = []
/** Stands in for the model that sorts: it names the loan, whatever the question. Each call has a price. */
const model: Model = { generate: async (r) => { asked.push(r); const json = { none: false, order: ['loan'] }; return { text: JSON.stringify(json), json, model: r.model, provider: 'x', tokensIn: 900, tokensOut: 100, costUsd: 0.02 } } }
const sql = (q: string, a: unknown[] = []) => root.forTenant(T).query(q, a)
const kept = async () => JSON.stringify([await sql(`select * from knowledge_chunks where base = 'bank' order by document_id, n`), await sql(`select revision, settings from knowledge_bases where name = 'bank'`)])

beforeAll(async () => {
  root = await createPgliteDatabase()
  await migrate(root)
  await applyDocumentMigrations(root)
  k = new KnowledgeStore({ root, documents: new MemoryDocuments(), reader: new PureJsReader(), embedder, model: () => model })
  await k.create(T, { title: 'Bank' }, 'me')
  await k.add(T, 'bank', { id: 'card', title: 'Card', data: CARD }, 'me')
  await k.add(T, 'bank', { id: 'loan', title: 'Loan', data: 'The loan fee is 9 euro a month.' }, 'me')
  await k.add(T, 'bank', { id: 'hours', title: 'Hours', data: 'We are open from 9 to 5.' }, 'me')
}, 60_000)
afterAll(() => root.close())

describe('the test bench of a collection', () => {
  it('needs questions first', async () => {
    await expect(k.bench(T, 'bank', { a: A, b: B, by: 'me' })).rejects.toThrow(/Write a few questions first/)
    await k.addQuestion(T, 'bank', { question: 'fee month', documents: ['loan'] })
    await k.addQuestion(T, 'bank', { question: 'card fee', documents: [], quotes: [{ document: 'card', text: 'The card fee is 5 euro a month.' }] })
    await k.addQuestion(T, 'bank', { question: 'card limit euro', documents: [], quotes: [{ document: 'card', text: 'The card limit is 2000 euro.' }] })
    await k.addQuestion(T, 'bank', { question: 'weather tomorrow', documents: [] })
    await k.addQuestion(T, 'bank', { question: 'open 9', documents: ['hours'] })
    await k.addQuestion(T, 'bank', { question: 'euro exchange rate', documents: [] })
  })

  it('gives the numbers that were worked out by hand, for both sides', async () => {
    const before = await kept()
    const r = await k.bench(T, 'bank', { a: A, b: B, by: 'ann' })
    expect(r).toMatchObject({ id: null, by: 'ann' })
    // each side says the complete settings it ran with: what it set, and the rest as the base has it
    expect(r.a).toMatchObject({ chunk: { by: 'headings', size: 1200, overlap: 150 }, search: { methods: ['terms'], take: 1, least: 0.5, perDocument: 2, candidates: 30, rerank: null } })
    expect(r.b).toMatchObject({ chunk: { by: 'document', size: 1200, overlap: 150 }, search: { methods: ['terms'], take: 2, least: 0.3 } })

    expect(r.a).toMatchObject({ passages: 4, answerable: 4, unanswerable: 2, right: 5, recall: 0.75, mrr: 0.75, ndcg: 0.75, silent: 1 })
    expect(r.a.nothing).toBeCloseTo(2 / 6, 12)
    expect(r.b).toMatchObject({ passages: 3, answerable: 4, unanswerable: 2, right: 5, recall: 1, mrr: 0.875, silent: 0.5 })
    expect(r.b.ndcg).toBeCloseTo((1 / Math.log2(3) + 3) / 4, 12)
    expect(r.b.ndcg).toBeCloseTo(0.9077324, 6)
    expect(r.b.nothing).toBeCloseTo(1 / 6, 12)

    expect(r.questions.map((q) => [q.id, q.answerable, q.a.rank, q.a.passages, q.b.rank, q.b.passages, q.better])).toEqual([
      [1, true, 0, 1, 2, 2, 'b'],
      [2, true, 1, 1, 1, 2, 'same'],
      [3, true, 1, 1, 1, 2, 'same'],
      [4, false, null, 0, null, 0, 'same'],
      [5, true, 1, 1, 1, 2, 'same'],
      [6, false, null, 0, null, 2, 'a'],
    ])
    expect(r.better).toEqual({ a: 1, b: 1, same: 4 })

    // no model was asked and nothing was embedded, and the result says so
    for (const side of [r.a, r.b]) {
      expect(side).toMatchObject({ modelCalls: 0, modelFailed: 0, modelTokens: 0, costUsd: 0, embeddedTokens: 0, warnings: [] })
      expect(side.ms.average).toBeGreaterThanOrEqual(0)
      expect(side.ms.slowest).toBeGreaterThanOrEqual(side.ms.average)
    }
    expect([asked, embedded]).toEqual([[], []])
    // the passages that are kept, the settings and the count of changes of the base are what they were
    expect(await kept()).toBe(before)
    expect(await sql('select 1 from knowledge_bench_runs')).toEqual([])
    expect(await k.benchRuns(T, 'bank')).toEqual([])
  })

  it('counts the calls of a model that sorts, and what they cost', async () => {
    // It names the loan each time, and side B keeps only what it names. Question 1: the loan, right. Question 2: the loan,
    // wrong. Question 3: the loan is not among card#2 and card#1, so its answer is no order of them and the search stands.
    // Question 5: the loan, wrong. Questions 4 and 6 found nothing, so nobody is asked.
    const sorted: BenchSettings = { search: { ...A.search, take: 1, rerank: 'sorter', rerankMode: 'pick' } }
    const r = await k.bench(T, 'bank', { a: A, b: sorted, by: 'ann' })
    expect(asked).toHaveLength(4)
    expect(r.a).toMatchObject({ modelCalls: 0, costUsd: 0 })
    expect(r.b).toMatchObject({ modelCalls: 4, modelFailed: 1, modelTokens: 4000, recall: 0.5, mrr: 0.5, ndcg: 0.5 })
    expect(r.b.costUsd).toBeCloseTo(0.08, 10)
    expect(r.b.warnings).toEqual(['For 1 of 4 questions sorter gave no usable answer, and the order of the search was kept: its answer was not an order of these passages'])
    expect(r.questions.map((q) => [q.a.rank, q.b.rank, q.better])).toEqual([[0, 1, 'b'], [1, 0, 'a'], [1, 1, 'same'], [null, null, 'same'], [1, 0, 'a'], [null, null, 'same']])
  })

  it('refuses a side that searches by meaning while the collection has no embedding model', async () => {
    const e = await k.bench(T, 'bank', { a: A, b: { search: { methods: ['terms', 'meaning'] } }, by: 'ann' }).catch((x) => x)
    expect(e.message).toBe('Side B asks for search by meaning, and this collection has no embedding model. Choose one in its settings first, or take "meaning" out of this side.')
    expect(e.kind).toBe('bad_request')
    await expect(k.bench(T, 'bank', { a: { chunk: { size: 100, overlap: 90 } }, b: B, by: 'ann' })).rejects.toThrow(/Side A: passages may repeat at most half/)
    await expect(k.bench(T, 'bank', { a: A, b: { search: { methods: [] } }, by: 'ann' })).rejects.toThrow(/Side B: choose at least one way/)
  })

  it('counts the tokens it has embedded, and keeps no vector it made', async () => {
    await k.configure(T, 'bank', { settings: { embedding: { provider: 'compatible', model: 'stand-in' } } }, 'me')
    expect(await k.embed(T, 'bank')).toMatchObject({ done: 4, left: 0 })
    const tokens = (await k.get(T, 'bank')).embeddedTokens
    const before = await kept()
    embedded = []
    const meaning: BenchSettings['search'] = { methods: ['meaning'], take: 1, least: 0.5 }
    const r = await k.bench(T, 'bank', { a: { search: meaning }, b: { chunk: { by: 'document' }, search: meaning }, by: 'ann' })
    // side A has the vectors of its four passages, so only its six questions are sent: 6 texts of 10 tokens
    expect(r.a).toMatchObject({ passages: 4, embeddedTokens: 60, modelCalls: 0, warnings: [] })
    // side B cuts another way, so its three passages get a vector for this run, and then the six questions
    expect(r.b).toMatchObject({ passages: 3, embeddedTokens: 90, modelCalls: 0 })
    expect(embedded.map((x) => x.length)).toEqual([1, 1, 1, 1, 1, 1, 3, 1, 1, 1, 1, 1, 1])
    // "open 9" is about opening, and so is only the hours document
    expect(r.questions[4]).toMatchObject({ a: { rank: 1, passages: 1 }, b: { rank: 1, passages: 1 }, better: 'same' })
    expect((await k.get(T, 'bank')).embeddedTokens).toBe(tokens + 150)
    expect(await kept()).toBe(before)
  })

  it('keeps a run when asked to, and the last ones only', async () => {
    const first = await k.bench(T, 'bank', { a: A, b: B, save: true, by: 'ann' })
    expect(first).toMatchObject({ id: 1, by: 'ann', better: { a: 1, b: 1, same: 4 } })
    const runs = await k.benchRuns(T, 'bank')
    expect(runs).toHaveLength(1)
    expect(runs[0]).toEqual(first)
    for (let i = 0; i < MOST_BENCH_RUNS + 2; i++) await k.bench(T, 'bank', { a: A, b: A, save: true, by: 'ben' })
    const all = await k.benchRuns(T, 'bank')
    expect(all).toHaveLength(MOST_BENCH_RUNS)
    // 53 were saved: the newest is number 53 and the oldest one kept is number 4
    expect([all[0]!.id, all.at(-1)!.id]).toEqual([53, 4])
    expect(all[0]!.better).toEqual({ a: 0, b: 0, same: 6 })
    await k.remove(T, 'bank', 'me')
    expect(await sql('select 1 from knowledge_bench_runs')).toEqual([])
  })
})
