import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MemoryDocuments, createPgliteDatabase, migrate } from '@ap/adapters'
import { DEFAULT_SETTINGS, KnowledgeStore, PassageIndex, PureJsReader, applyDocumentMigrations, phrasesOf, rank } from '@ap/documents'
import type { DatabaseRoot, Model, ModelRequest } from '@ap/ports'

/**
 * Three made-up passages. The words that count (the others are too common to be searched):
 *   a: card, fee, 5, euro, month
 *   b: loan, fee, 9, euro, month, charged, once
 *   c: open, 9, 5
 */
const CARD = 'The card fee is 5 euro a month.'
const LOAN = 'The loan fee is 9 euro\n   a month. The Loan Fee is charged once.'
const HOURS = 'We are open from 9 to 5.'
const index = new PassageIndex([
  { id: 'a', document: 'a', tags: [], head: 'Card', body: CARD },
  { id: 'b', document: 'b', tags: [], head: 'Loan', body: LOAN },
  { id: 'c', document: 'c', tags: [], head: 'Hours', body: HOURS },
])
const found = (q: string, o = {}) => rank(index, q, { ...DEFAULT_SETTINGS.search, ...o }).map((r) => [index.passages[r.at]!.id, Math.round(r.match * 100) / 100])
const ids = (q: string, o = {}) => found(q, o).map((x) => x[0])

describe('exact search', () => {
  it('takes the phrases in quotation marks, or the whole question when there are none', () => {
    expect(phrasesOf('how much is the "Loan  Fee" per \u201cmonth\u201d?')).toEqual(['loan fee', 'month'])
    expect(phrasesOf('  Euro a\nMonth? ')).toEqual(['euro a month'])
    expect(phrasesOf('""')).toEqual([])
  })
  it('finds a phrase word for word, whatever the capital letters and the white space', () => {
    expect(found('"loan fee"', { methods: ['exact'] })).toEqual([['b', 1]])
    // both have it once, so the order is that of the documents
    expect(found('Euro A  Month?', { methods: ['exact'] })).toEqual([['a', 1], ['b', 1]])
    // the same words in another order are not the phrase
    expect(found('fee loan', { methods: ['exact'] })).toEqual([])
    expect(found('"month a euro"', { methods: ['exact'] })).toEqual([])
  })
  it('says which share of several phrases a passage has', () => {
    // b has both phrases, a only the second
    expect(found('the "loan fee" per "month"', { methods: ['exact'] })).toEqual([['b', 1], ['a', 0.5]])
    expect(found('the "loan fee" per "month"', { methods: ['exact'], least: 0.6 })).toEqual([['b', 1]])
  })
  it('does not look in the line a model wrote about a passage', () => {
    const lined = new PassageIndex([{ id: 'x', document: 'x', tags: [], head: 'Fees', body: 'About the gold card.\nIt costs 5 euro.', own: 'It costs 5 euro.' }])
    const ask = (q: string, methods: ('exact' | 'terms')[]) => rank(lined, q, { ...DEFAULT_SETTINGS.search, methods }).length
    expect(ask('"gold card"', ['exact'])).toBe(0)
    expect(ask('"costs 5 euro"', ['exact'])).toBe(1)
    // the other ways of searching by words do read the line
    expect(ask('gold card', ['terms'])).toBe(1)
  })
})

describe('terms search', () => {
  it('gives the plain share of the words of the question', () => {
    // of loan, fee, month, open: b has three, a has two, c has one
    expect(found('loan fee month open', { methods: ['terms'] })).toEqual([['b', 0.75], ['a', 0.5], ['c', 0.25]])
  })
  it('puts its list together with the others by rank', () => {
    const r = rank(index, '"loan fee" month', { ...DEFAULT_SETTINGS.search, methods: ['exact', 'terms'] })
    expect(r.map((x) => index.passages[x.at]!.id)).toEqual(['b', 'a'])
    expect(r[0]!.by).toMatchObject({ exact: { rank: 1, match: 1 }, terms: { rank: 1, match: 1 } })
    expect(Object.keys(r[1]!.by)).toEqual(['terms'])
  })
})

describe('the lowest match that counts', () => {
  const q = 'loan fee month open'
  it('is used in place of the level, for a plain share', () => {
    expect(ids(q, { methods: ['terms'], least: 0.5 })).toEqual(['b', 'a'])
    expect(ids(q, { methods: ['terms'], least: 0.75 })).toEqual(['b'])
    expect(ids(q, { methods: ['terms'], least: 0.76 })).toEqual([])
    // the level alone: "strict" asks for 0.45
    expect(ids(q, { methods: ['terms'], strictness: 'strict' })).toEqual(['b', 'a'])
    expect(ids(q, { methods: ['terms'], strictness: 'strict', least: 0 })).toEqual(['b', 'a', 'c'])
  })
  it('is used in place of the level for BM25 too', () => {
    // A word in one passage of three weighs ln(1 + 2.5 / 1.5) = 0.981, a word in two ln(1 + 1.5 / 2.5) = 0.470.
    // The question weighs 0.981 + 0.470 + 0.470 + 0.981 = 2.902. So b covers 1.921 / 2.902 = 0.66 of it,
    // a covers 0.940 / 2.902 = 0.32 and c covers 0.981 / 2.902 = 0.34.
    expect(ids(q, { methods: ['keyword'], strictness: 'strict' })).toEqual(['b'])
    expect(ids(q, { methods: ['keyword'], strictness: 'strict', least: 0.3 }).sort()).toEqual(['a', 'b', 'c'])
    expect(ids(q, { methods: ['keyword'], strictness: 'loose', least: 0.33 }).sort()).toEqual(['b', 'c'])
    expect(found(q, { methods: ['keyword'], least: 0 }).find((x) => x[0] === 'b')).toEqual(['b', 0.66])
  })
  it('is used in place of the level for meaning too', () => {
    const vectors = new PassageIndex([
      { id: 'near', document: 'near', tags: [], head: '', body: 'x', vector: [1, 0] },
      { id: 'far', document: 'far', tags: [], head: '', body: 'y', vector: [0.6, 0.8] },
    ])
    const ask = (o: object) => rank(vectors, 'anything', { ...DEFAULT_SETTINGS.search, methods: ['meaning'], vector: [1, 0], ...o }).map((r) => vectors.passages[r.at]!.id)
    // the cosines are 1 and 0.6
    expect(ask({ strictness: 'strict' })).toEqual(['near', 'far'])
    expect(ask({ strictness: 'loose', least: 0.7 })).toEqual(['near'])
  })
})

describe('settings of a knowledge base, old and new', () => {
  let root: DatabaseRoot
  let k: KnowledgeStore
  let calls: ModelRequest[] = []
  let answer: unknown = {}
  const model: Model = { generate: async (r) => { calls.push(r); return { text: JSON.stringify(answer), json: answer, model: r.model, provider: 'x', tokensIn: 10, tokensOut: 1, costUsd: 0 } } }
  const names = (r: { passages: { id: string }[] }) => r.passages.map((p) => p.id)
  const q = 'loan fee month open'
  beforeAll(async () => {
    root = await createPgliteDatabase()
    await migrate(root)
    await applyDocumentMigrations(root)
    k = new KnowledgeStore({ root, documents: new MemoryDocuments(), reader: new PureJsReader(), model: () => model })
    await k.create('t1', { title: 'Fees' }, 'me')
    await k.add('t1', 'fees', { title: 'Card', data: CARD }, 'me')
    await k.add('t1', 'fees', { title: 'Loan', data: LOAN }, 'me')
    await k.add('t1', 'fees', { title: 'Hours', data: HOURS }, 'me')
  }, 60_000)
  afterAll(() => root.close())

  it('loads settings that were saved before any of this, and searches as it did then', async () => {
    // as a base of the first version kept them: no model that sorts, no line of context, no lowest match, no mode
    const old = { chunk: { by: 'headings', size: 1200, overlap: 150 }, search: { methods: ['keyword', 'fuzzy'], take: 4, candidates: 30, perDocument: 2, strictness: 'strict' }, embedding: null }
    await root.forTenant('t1').query(`update knowledge_bases set settings = $1::jsonb, revision = revision + 1 where name = 'fees'`, [JSON.stringify(old)])
    const b = await k.get('t1', 'fees')
    expect(b.settings).toEqual({ ...old, search: { ...old.search, rerank: null }, context: null })
    expect(b.settings.search.least).toBeUndefined()
    expect(b.settings.search.rerankMode).toBeUndefined()
    // "strict" as before: only the passage that covers 0.66 of the question (see the numbers above)
    expect(names(await k.search('t1', 'fees', q))).toEqual(['loan'])
    expect(calls).toEqual([])
    // another setting is saved next to the old ones, and they stay as they were
    const saved = await k.configure('t1', 'fees', { settings: { search: { take: 3 } } }, 'me')
    expect(saved.settings.search).toEqual({ ...old.search, take: 3, rerank: null })
    expect(names(await k.search('t1', 'fees', q))).toEqual(['loan'])
  })
  it('keeps a lowest match, uses it, and goes back to the level when it is taken away', async () => {
    const saved = await k.configure('t1', 'fees', { settings: { search: { least: 0.3, methods: ['keyword', 'exact', 'terms'] } } }, 'me')
    expect(saved.settings.search).toMatchObject({ least: 0.3, strictness: 'strict', methods: ['keyword', 'exact', 'terms'] })
    const r = await k.search('t1', 'fees', q)
    expect(names(r).sort()).toEqual(['card', 'hours', 'loan'])
    expect(r.searched).toEqual(['keyword', 'exact', 'terms'])
    expect(r.passages.find((p) => p.id === 'loan')!.by).toMatchObject({ keyword: { rank: 1 }, terms: { rank: 1, score: 0.75 } })
    await k.configure('t1', 'fees', { settings: { search: { least: null, methods: ['keyword'] } } }, 'me')
    expect(names(await k.search('t1', 'fees', q))).toEqual(['loan'])
  })
  it('keeps only what the model names when it is set to pick, and all of it in the old mode', async () => {
    await k.configure('t1', 'fees', { settings: { search: { least: 0, rerank: 'sorter' } } }, 'me')
    answer = { none: false, order: ['hours'] }
    // as before: the named one first, and the ones it left out behind it
    const sorted = await k.search('t1', 'fees', q)
    expect(names(sorted)).toHaveLength(3)
    expect(names(sorted)[0]).toBe('hours')
    expect(sorted.sorted).toEqual({ model: 'sorter', read: 3, chosen: 1 })
    const picked = await k.search('t1', 'fees', q, { rerankMode: 'pick' })
    expect(names(picked)).toEqual(['hours'])
    expect(picked.sorted).toEqual({ model: 'sorter', read: 3, chosen: 1 })
    // saved, and in the order the model gave
    answer = { none: false, order: ['card', 'loan', 'made-up'] }
    expect((await k.configure('t1', 'fees', { settings: { search: { rerankMode: 'pick' } } }, 'me')).settings.search.rerankMode).toBe('pick')
    expect(names(await k.search('t1', 'fees', q))).toEqual(['card', 'loan'])
    // "none" is nothing in both modes, and an answer that makes no sense keeps the order of the search
    answer = { none: true, order: [] }
    expect(await k.search('t1', 'fees', q)).toMatchObject({ found: false, passages: [] })
    answer = { winner: 1 }
    const kept = await k.search('t1', 'fees', q)
    expect(names(kept)).toHaveLength(3)
    expect(kept.warnings[0]).toMatch(/^Not sorted again by sorter/)
  })
})
