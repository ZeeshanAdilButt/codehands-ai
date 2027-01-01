import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MemoryDocuments, createPgliteDatabase, migrate } from '@ap/adapters'
import { DEFAULT_SETTINGS, KnowledgeStore, PassageIndex, PureJsReader, applyDocumentMigrations, linkOf, phrasesOf, rank, type SearchMethod } from '@ap/documents'
import type { DatabaseRoot, Model } from '@ap/ports'

/**
 * Review of the new ways to search and of the link of a passage. Every test here fails because of a defect; the lines
 * marked "control" pass and show that the set-up is right.
 *
 * Three made-up clauses of a rule book:
 *   one    Rules > WT-1 Booking   Book early.
 *   ten    Rules > WT-10 Pets     No pets. We serve coffee.
 *   fees   Rules > WT-2 Fees      The fee is 5 euro at the customer's own risk (with the curly apostrophe of a text program). See clause 4.1.
 */
const index = new PassageIndex([
  { id: 'one', document: 'one', tags: [], head: 'Rules > WT-1 Booking', body: 'Book early.' },
  { id: 'ten', document: 'ten', tags: [], head: 'Rules > WT-10 Pets', body: 'No pets. We serve coffee.' },
  { id: 'fees', document: 'fees', tags: [], head: 'Rules > WT-2 Fees', body: 'The fee is 5 euro at the customer\u2019s own risk. See clause 4.1.' },
])
const found = (q: string, methods: SearchMethod[], o = {}) => rank(index, q, { ...DEFAULT_SETTINGS.search, methods, ...o }).map((r) => index.passages[r.at]!.id)

describe('review: exact search', () => {
  it('finds a clause number as a whole, not as the start of another number', () => {
    // control: the clause is found
    expect(found('What does "WT-1" say?', ['exact'])).toContain('one')
    // WT-10 is another clause. The docs name "a clause number, a product code" as what exact search is good for
    expect(found('What does "WT-1" say?', ['exact']), '"WT-1" also finds WT-10, with the same match of 1').toEqual(['one'])
  })

  it('finds a word as a whole, not inside a longer word', () => {
    expect(found('"fee"', ['exact'])).toContain('fees')
    expect(found('"fee"', ['exact']), '"fee" is found inside "coffee"').toEqual(['fees'])
  })

  it('finds a fixed wording whichever apostrophe was typed', () => {
    // control: with the apostrophe of the document it is found
    expect(found('"the customer\u2019s own risk"', ['exact'])).toEqual(['fees'])
    // a keyboard types the straight one, a text program writes the curly one
    expect(found('"the customer\'s own risk"', ['exact']), 'typed with the straight apostrophe, the wording is not found').toEqual(['fees'])
  })

  it('knows the quotation marks of other languages, and single ones', () => {
    // control: the three kinds it knows
    expect([phrasesOf('the "fee" now'), phrasesOf('the \u201cfee\u201d now'), phrasesOf('the \u00abfee\u00bb now')]).toEqual([['fee'], ['fee'], ['fee']])
    // German low and high marks, single curly marks, and the corner marks of Japanese. Each gives the whole question with the marks in it, which no passage holds
    expect([phrasesOf('the \u201efee\u201c now'), phrasesOf('the \u2018fee\u2019 now'), phrasesOf('the \u300cfee\u300d now')]).toEqual([['fee'], ['fee'], ['fee']])
  })
})

describe('review: terms search', () => {
  it('counts a clause number as one word of the question', () => {
    // control: the clause that has the number is first
    expect(found('What does WT-1 say?', ['terms'], { least: 0 })[0]).toBe('one')
    // "fees" has neither "WT-1" nor "say". It has "WT" of WT-2 and the "1" of 4.1, and that is counted as half of the question
    expect(found('What does WT-1 say?', ['terms'], { least: 0.5 }), 'WT-1 is counted as the three words wt1, wt and 1').toEqual(['one'])
  })
})

describe('review: the link of a passage', () => {
  it('is handed on as a parsed address, without marks that break out of a page', () => {
    // control: the kinds of address are held
    for (const u of ['javascript:alert(1)', 'data:text/html,x', 'vbscript:x', 'file:///c:/x', 'ftp://a.example', '//a.example', 'http://javascript:alert(1)', 'java\nscript:alert(1)']) expect(linkOf(u), u).toBeUndefined()
    expect(linkOf(' https://a.example/x ')).toBe('https://a.example/x')
    // a control character, a mark that turns the reading direction, a quotation mark and an angle bracket go through as typed
    for (const u of ['https://a.example/\u0001x', 'https://a.example/\u202Egpj.exe', 'https://a.example/"onmouseover="alert(1)', 'https://a.example/<script>']) {
      expect(linkOf(u) ?? '', JSON.stringify(u)).not.toMatch(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069"<>]/)
    }
  })
})

describe('review: a model that picks', () => {
  let root: DatabaseRoot
  let k: KnowledgeStore
  let answer: unknown = {}
  const model: Model = { generate: async (r) => ({ text: JSON.stringify(answer), json: answer, model: r.model, provider: 'x', tokensIn: 10, tokensOut: 1, costUsd: 0 }) }
  const names = async () => (await k.search('t1', 'rules', 'fee euro pets')).passages.map((p) => p.id)
  beforeAll(async () => {
    root = await createPgliteDatabase()
    await migrate(root)
    await applyDocumentMigrations(root)
    k = new KnowledgeStore({ root, documents: new MemoryDocuments(), reader: new PureJsReader(), model: () => model })
    await k.create('t1', { title: 'Rules' }, 'me')
    await k.add('t1', 'rules', { id: 'fees', title: 'Fees', data: 'The fee is 5 euro.' }, 'me')
    await k.add('t1', 'rules', { id: 'pets', title: 'Pets', data: 'No pets.' }, 'me')
    await k.configure('t1', 'rules', { settings: { search: { methods: ['terms'], least: 0, rerank: 'sorter', rerankMode: 'pick' } } }, 'me')
  }, 60_000)
  afterAll(() => root.close())

  it('hands over nothing that the model did not name', async () => {
    // control: it keeps the one that is named, and nothing when the model says that none helps
    answer = { none: false, order: ['pets'] }
    expect(await names()).toEqual(['pets'])
    answer = { none: true, order: [] }
    expect(await names()).toEqual([])
    // the model names no passage, or only one that is not there: every passage the search found is handed over
    answer = { none: false, order: [] }
    const nothingNamed = await names()
    answer = { none: false, order: ['made-up'] }
    const unknownNamed = await names()
    expect([nothingNamed, unknownNamed], 'set to pick, and both passages are handed over though the model named neither').toEqual([[], []])
  })
})
