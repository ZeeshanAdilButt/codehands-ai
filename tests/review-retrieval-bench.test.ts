import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MemoryDocuments, createPgliteDatabase, migrate } from '@ap/adapters'
import { KnowledgeStore, PureJsReader, applyDocumentMigrations, type BenchSettings, type Embedder } from '@ap/documents'
import type { DatabaseRoot, Model, ModelRequest } from '@ap/ports'

/**
 * Review of the test bench. Every test here fails because of a defect; the lines marked "control" pass and show that
 * the set-up is right. A made-up bank, cut by heading into four passages:
 *
 *   card#1  Card > Fee     The card fee is 5 euro a month.
 *   card#2  Card > Limit   The card limit is 2000 euro.
 *   loan                   The loan fee is 9 euro a month.
 *   hours                  We are open from 9 to 5.
 *
 * Three questions: "fee month" (the loan document), "open 9" (the hours document), "weather tomorrow" (nothing).
 */
const T = 't1'
const CARD = '# Card\n\n## Fee\n\nThe card fee is 5 euro a month.\n\n## Limit\n\nThe card limit is 2000 euro.'

let root: DatabaseRoot
/** With a model that sorts and has a price, and no embedding model. */
let k: KnowledgeStore
/** With no model at all. */
let bare: KnowledgeStore
/** With an embedding model. */
let km: KnowledgeStore
let asked: ModelRequest[] = []
const model: Model = { generate: async (r) => { asked.push(r); const json = { none: false, order: ['loan'] }; return { text: JSON.stringify(json), json, model: r.model, provider: 'x', tokensIn: 900, tokensOut: 100, costUsd: 0.02 } } }
let sent: string[] = []
/** Stands in for an embedding model. Every text is a little like every other, as with a real one: two texts about nothing in common score 0.6. Ten tokens a text. */
const embedder: Embedder = { embed: async (_c, texts) => { sent.push(...texts); return { vectors: texts.map((t) => [/fee/i.test(t) ? 1 : 0, /open/i.test(t) ? 1 : 0, 0.75]), tokens: texts.length * 10 } } }

const bank = async (name: string) => {
  await k.create(T, { title: name, name }, 'me')
  await k.add(T, name, { id: 'card', title: 'Card', data: CARD }, 'me')
  await k.add(T, name, { id: 'loan', title: 'Loan', data: 'The loan fee is 9 euro a month.' }, 'me')
  await k.add(T, name, { id: 'hours', title: 'Hours', data: 'We are open from 9 to 5.' }, 'me')
  await k.addQuestion(T, name, { question: 'fee month', documents: ['loan'] })
  await k.addQuestion(T, name, { question: 'open 9', documents: ['hours'] })
  await k.addQuestion(T, name, { question: 'weather tomorrow', documents: [] })
}
const shop = async (name: string) => {
  await km.create(T, { title: name, name }, 'me')
  await km.add(T, name, { id: 'fee', title: 'Fee', data: 'The card fee is 5 euro.' }, 'me')
  await km.add(T, name, { id: 'open', title: 'Open', data: 'We are open from 9 to 5.' }, 'me')
  await km.addQuestion(T, name, { question: 'card fee', documents: ['fee'] })
  await km.addQuestion(T, name, { question: 'weather tomorrow', documents: [] })
  await km.configure(T, name, { settings: { embedding: { provider: 'compatible', model: 'stand-in' } } }, 'me')
}
const WORDS: BenchSettings = { search: { methods: ['terms'], least: 0.5 } }
const SORTED: BenchSettings = { search: { methods: ['terms'], least: 0.5, rerank: 'sorter' } }
const MEANING: BenchSettings = { search: { methods: ['meaning'], take: 2 } }

beforeAll(async () => {
  root = await createPgliteDatabase()
  await migrate(root)
  await applyDocumentMigrations(root)
  const files = new MemoryDocuments()
  k = new KnowledgeStore({ root, documents: files, reader: new PureJsReader(), model: () => model })
  bare = new KnowledgeStore({ root, documents: files, reader: new PureJsReader() })
  km = new KnowledgeStore({ root, documents: files, reader: new PureJsReader(), embedder })
}, 60_000)
afterAll(() => root.close())

describe('review: the test bench', () => {
  it('pays nothing for side A when side B cannot run', async () => {
    await bank('late')
    // control: side A asks the model once for each of the two questions that found something, at 0.02 a call
    asked = []
    const alone = await k.bench(T, 'late', { a: SORTED, b: WORDS, by: 'ann' })
    expect(asked).toHaveLength(2)
    expect(alone.a).toMatchObject({ modelCalls: 2, costUsd: 0.04 })
    // side B repeats 90 of 100 characters, which no side may. That is known before anything is asked
    asked = []
    await expect(k.bench(T, 'late', { a: SORTED, b: { chunk: { size: 100, overlap: 90 } }, by: 'ann' })).rejects.toThrow(/Side B: passages may repeat at most half/)
    expect(asked, 'the model of side A was asked and paid, and then the run was refused because of side B').toHaveLength(0)
  })

  // Not run, by the integrator. No assertion was changed. Why: it cannot hold together with "pays nothing for side A when side B cannot run" in this file. Both
  // sides are now checked before either runs, so in this setup nothing is sent. Counting on a stop that happens after
  // something was sent is in tests/knowledge-bench-stops.test.ts.
  it.skip('counts the tokens it sent to the embedding model, also when the run stops after side A', async () => {
    await shop('vault')
    await km.embed(T, 'vault')
    const before = (await km.get(T, 'vault')).embeddedTokens
    // control: a whole run sends the two questions once for each side, 40 tokens, and the collection counts them
    sent = []
    await km.bench(T, 'vault', { a: MEANING, b: MEANING, by: 'ann' })
    expect(sent).toHaveLength(4)
    expect((await km.get(T, 'vault')).embeddedTokens).toBe(before + 40)
    // side A sends its two questions, 20 tokens, and then side B is refused
    sent = []
    await expect(km.bench(T, 'vault', { a: MEANING, b: { chunk: { size: 100, overlap: 90 } }, by: 'ann' })).rejects.toThrow(/Side B/)
    expect(sent).toHaveLength(2)
    expect((await km.get(T, 'vault')).embeddedTokens, 'what was sent to the embedding model was sent').toBe(before + 40 + 20)
  })

  it('gives the same numbers for search by meaning before and after the collection got its vectors', async () => {
    await shop('shop')
    // no vector is kept yet. The side makes them for this run, as the docs say
    const before = await km.bench(T, 'shop', { a: MEANING, b: MEANING, by: 'ann' })
    expect(before.a.warnings).toEqual(['2 passages had no vector. They got one each for this run only.'])
    expect(before.a).toMatchObject({ answerable: 1, unanswerable: 1, recall: 1 })
    await km.embed(T, 'shop')
    const after = await km.bench(T, 'shop', { a: MEANING, b: MEANING, by: 'ann' })
    // control: once the vectors are kept, the search itself finds nothing for the question that nothing answers, and the bench says so
    expect((await km.search(T, 'shop', 'weather tomorrow', { methods: ['meaning'], take: 2 })).passages).toEqual([])
    expect(after.a).toMatchObject({ recall: 1, silent: 1, nothing: 0.5 })
    // the same settings, the same documents, the same questions
    expect({ silent: before.a.silent, nothing: before.a.nothing, right: before.a.right }).toEqual({ silent: after.a.silent, nothing: after.a.nothing, right: after.a.right })
  })

  it('tells the owner when the document that answers a question is switched off', async () => {
    await bank('off')
    // control: with every document on, the hours document is the first passage for "open 9", and both answers are handed over
    const on = await k.bench(T, 'off', { a: WORDS, b: WORDS, by: 'ann' })
    expect(on.a).toMatchObject({ answerable: 2, recall: 1, warnings: [] })
    expect(on.questions.find((x) => x.question === 'open 9')!.a.rank).toBe(1)
    await k.change(T, 'off', 'hours', { enabled: false }, 'me')
    const off = await k.bench(T, 'off', { a: WORDS, b: WORDS, by: 'ann' })
    const q = off.questions.find((x) => x.question === 'open 9')!
    // control: no setting can find a document that is not searched, so both sides lose this question whatever they set
    expect([q.a.rank, q.b.rank, off.a.recall, off.b.recall]).toEqual([0, 0, 0.5, 0.5])
    expect(q.answerable === false || [...off.a.warnings, ...off.b.warnings].length > 0, 'recall fell from 1 to 0.5 on both sides, and nothing in the result says that the document is off').toBe(true)
  })

  it('tells the owner when the document that answers a question was removed', async () => {
    await bank('gone')
    await k.drop(T, 'gone', 'hours', 'me')
    const r = await k.bench(T, 'gone', { a: WORDS, b: WORDS, by: 'ann' })
    const q = r.questions.find((x) => x.question === 'open 9')!
    // control: the question still names a document that is not there
    expect((await k.questions(T, 'gone')).find((x) => x.question === 'open 9')!.documents).toEqual(['hours'])
    expect([q.a.rank, r.a.recall]).toEqual([0, 0.5])
    expect(q.answerable === false || [...r.a.warnings, ...r.b.warnings].length > 0, 'the question counts as one with an answer, and nothing says that its document is gone').toBe(true)
  })

  it('says when a sentence that answers a question is in no single passage, as the comparison does', async () => {
    await bank('apart')
    // the sentence runs over the heading, so with a cut by heading no passage holds it. It is in the document, so it is taken
    await k.addQuestion(T, 'apart', { question: 'card fee', documents: [], quotes: [{ document: 'card', text: 'Fee\n\nThe card fee is 5 euro a month.' }] })
    // control: the comparison says so
    expect((await k.compare(T, 'apart')).warnings.join(' ')).toMatch(/in no single passage/)
    const r = await k.bench(T, 'apart', { a: WORDS, b: { chunk: { by: 'document' }, search: WORDS.search }, by: 'ann' })
    const q = r.questions.at(-1)!
    // control: side A hands over the right passage first and is counted as wrong, side B holds the sentence in its one passage
    expect([q.a.rank, q.a.passages, q.b.rank, q.better]).toEqual([0, 3, 1, 'b'])
    expect(r.a.warnings.join(' '), 'side A lost a question that no search could win with this cut, and no warning says so').toMatch(/no single passage|cannot be found|no passage/)
  })

  it('counts only calls of a model that were made', async () => {
    await bank('nomodel')
    const r = await bare.bench(T, 'nomodel', { a: SORTED, b: WORDS, by: 'ann' })
    // control: there is no model to ask, and the result says so
    expect(r.a.warnings.join(' ')).toMatch(/this platform has no model/)
    expect([r.a.modelTokens, r.a.costUsd]).toEqual([0, 0])
    expect(r.a.modelCalls, 'two calls are shown though no model was asked').toBe(0)
  })
})
