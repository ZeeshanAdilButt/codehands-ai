import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MemoryDocuments, createPgliteDatabase, migrate } from '@ap/adapters'
import { KnowledgeStore, MOST_VERSIONS, PureJsReader, applyDocumentMigrations, type Embedder } from '@ap/documents'
import type { DatabaseRoot, Model, ModelRequest } from '@ap/ports'

const T = 't1'
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
let root: DatabaseRoot
let k: KnowledgeStore
const files = new MemoryDocuments()
/** Stands in for an embedding model. It counts what it is sent, and can be away. */
let embedded: string[][] = []
let away = false
const embedder: Embedder = { embed: async (_c, texts) => { if (away) throw new Error('the provider is away'); embedded.push(texts); return { vectors: texts.map((t) => [t.length, 1, 0.5]), tokens: texts.length * 10 } } }
/** Stands in for the model that writes a line of context. */
let lines: ModelRequest[] = []
const model: Model = { generate: async (r) => { lines.push(r); const json = { context: 'About the fees of the bank.' }; return { text: JSON.stringify(json), json, model: r.model, provider: 'x', tokensIn: 50, tokensOut: 5, costUsd: 0.001 } } }
const sql = <R = Record<string, any>>(q: string, a: unknown[] = []) => root.forTenant(T).query<R & Record<string, any>>(q, a)
const doc = async (base: string, id: string) => (await k.documents(T, base)).find((d) => d.id === id)!

beforeAll(async () => {
  root = await createPgliteDatabase()
  await migrate(root)
  await applyDocumentMigrations(root)
  k = new KnowledgeStore({ root, documents: files, reader: new PureJsReader(), embedder, model: () => model })
  await k.create(T, { title: 'Notes' }, 'me')
}, 60_000)
afterAll(() => root.close())

describe('versions of a document', () => {
  it('starts at 1, with the hash of its text', async () => {
    const d = await k.add(T, 'notes', { id: 'rates', title: 'Rates', data: 'The rate is 3 percent.' }, 'ann')
    expect(d).toMatchObject({ version: 1, sha256: sha('The rate is 3 percent.'), details: {}, status: 'ready' })
    expect(await k.versions(T, 'notes', 'rates')).toMatchObject([{ version: 1, current: true, title: 'Rates', characters: 22, addedBy: 'ann' }])
  })
  it('keeps the content that other content takes the place of', async () => {
    const d = await k.add(T, 'notes', { id: 'rates', title: 'Rates', data: 'The rate is 4 percent.' }, 'ben')
    expect(d).toMatchObject({ version: 2, sha256: sha('The rate is 4 percent.') })
    expect(await k.versions(T, 'notes', 'rates')).toMatchObject([
      { version: 2, current: true, addedBy: 'ben', sha256: sha('The rate is 4 percent.') },
      { version: 1, current: false, addedBy: 'ann', sha256: sha('The rate is 3 percent.') },
    ])
    expect(await k.version(T, 'notes', 'rates', 1)).toMatchObject({ version: 1, current: false, text: 'The rate is 3 percent.' })
    expect(await k.version(T, 'notes', 'rates', 2)).toMatchObject({ version: 2, current: true, text: 'The rate is 4 percent.' })
    await expect(k.version(T, 'notes', 'rates', 7)).rejects.toThrow(/no version 7/)
    await expect(k.versions(T, 'notes', 'nothing')).rejects.toThrow(/no document "nothing"/)
    // only the content that is in use is searched
    expect((await k.search(T, 'notes', 'rate 4 percent')).passages[0]!.text).toBe('The rate is 4 percent.')
    expect((await k.search(T, 'notes', '"3 percent"', { methods: ['exact'] })).found).toBe(false)
  })
  it('makes no version when the same content comes again, also under another title', async () => {
    await k.add(T, 'notes', { id: 'rates', title: 'Rates', data: 'The rate is 4 percent.' }, 'cem')
    const d = await k.add(T, 'notes', { id: 'rates', title: 'Our rates', data: 'The rate is 4 percent.' }, 'cem')
    expect(d).toMatchObject({ version: 2, title: 'Our rates' })
    expect(await k.versions(T, 'notes', 'rates')).toHaveLength(2)
  })
  it('knows the same content of a document that was kept before there were hashes', async () => {
    await sql(`update knowledge_documents set sha256 = null where base = 'notes' and id = 'rates'`)
    expect((await doc('notes', 'rates')).sha256).toBe(sha('The rate is 4 percent.'))
    expect(await k.add(T, 'notes', { id: 'rates', title: 'Rates', data: 'The rate is 4 percent.' }, 'cem')).toMatchObject({ version: 2 })
    expect(await k.versions(T, 'notes', 'rates')).toHaveLength(2)
    // and other content after it keeps that one with its hash
    await sql(`update knowledge_documents set sha256 = null where base = 'notes' and id = 'rates'`)
    await k.add(T, 'notes', { id: 'rates', title: 'Rates', data: 'The rate is 5 percent.' }, 'cem')
    expect((await k.versions(T, 'notes', 'rates')).map((v) => [v.version, v.sha256])).toEqual([[3, sha('The rate is 5 percent.')], [2, sha('The rate is 4 percent.')], [1, sha('The rate is 3 percent.')]])
  })
  it('brings an earlier content back as a new version', async () => {
    const d = await k.restore(T, 'notes', 'rates', 1, 'dan')
    expect(d).toMatchObject({ version: 4, sha256: sha('The rate is 3 percent.'), addedBy: 'dan', passages: 1 })
    expect((await k.versions(T, 'notes', 'rates')).map((v) => [v.version, v.current])).toEqual([[4, true], [3, false], [2, false], [1, false]])
    expect((await k.search(T, 'notes', 'rate percent')).passages[0]!.text).toBe('The rate is 3 percent.')
    // version 1 has the words that are in use now: nothing to bring back, and no version is made
    expect(await k.restore(T, 'notes', 'rates', 1, 'dan')).toMatchObject({ version: 4 })
    expect(await k.versions(T, 'notes', 'rates')).toHaveLength(4)
    await expect(k.restore(T, 'notes', 'rates', 4, 'dan')).rejects.toThrow(/Version 4 is the one in use/)
    await expect(k.restore(T, 'notes', 'rates', 9, 'dan')).rejects.toThrow(/no version 9/)
    await expect(k.restore(T, 'notes', 'nothing', 1, 'dan')).rejects.toThrow(/no document "nothing"/)
  })
  it('does not keep the file of an earlier version, only its text', async () => {
    await k.add(T, 'notes', { filename: 'terms.md', data: 'Terms of May.' }, 'me')
    await k.add(T, 'notes', { filename: 'terms.md', data: 'Terms of June.' }, 'me')
    expect(await files.exists(`${T}/knowledge/notes/terms/terms.md`)).toBe(true)
    expect(await k.restore(T, 'notes', 'terms', 1, 'me')).toMatchObject({ version: 3, filename: 'terms.md' })
    expect(await files.exists(`${T}/knowledge/notes/terms/terms.md`)).toBe(false)
    expect((await k.document(T, 'notes', 'terms')).text).toBe('Terms of May.')
  })
  it(`keeps the last ${MOST_VERSIONS} earlier contents and drops the oldest`, async () => {
    await k.add(T, 'notes', { id: 'log', title: 'Log', data: 'Entry 1.' }, 'me')
    for (let i = 2; i <= MOST_VERSIONS + 5; i++) await k.add(T, 'notes', { id: 'log', title: 'Log', data: `Entry ${i}.` }, 'me')
    const all = await k.versions(T, 'notes', 'log')
    // 25 contents came: the one in use is version 25, and versions 24 down to 5 are kept
    expect(all).toHaveLength(MOST_VERSIONS + 1)
    expect([all[0]!.version, all.at(-1)!.version]).toEqual([25, 5])
    expect((await k.version(T, 'notes', 'log', 5)).text).toBe('Entry 5.')
    await expect(k.version(T, 'notes', 'log', 4)).rejects.toThrow(/no version 4/)
  })
  it('removes the versions with the document, and with the base', async () => {
    await k.drop(T, 'notes', 'log', 'me')
    expect(await sql(`select 1 from knowledge_document_versions where document_id = 'log'`)).toEqual([])
    expect(await k.add(T, 'notes', { id: 'log', title: 'Log', data: 'A new start.' }, 'me')).toMatchObject({ version: 1 })
    await k.create(T, { title: 'Short lived' }, 'me')
    await k.add(T, 'short-lived', { id: 'a', data: 'One.' }, 'me')
    await k.add(T, 'short-lived', { id: 'a', data: 'Two.' }, 'me')
    await k.remove(T, 'short-lived', 'me')
    expect(await sql(`select 1 from knowledge_document_versions where base = 'short-lived'`)).toEqual([])
  })
})

describe('details of a document', () => {
  it('keeps them when the content is replaced, and changes them when asked to', async () => {
    const d = await k.add(T, 'notes', { id: 'faq', title: 'Questions', data: 'Ask us.', details: { url: ' https://example.test/faq ', owner: 'Support', empty: ' ' } }, 'me')
    expect(d.details).toEqual({ url: 'https://example.test/faq', owner: 'Support' })
    expect((await k.add(T, 'notes', { id: 'faq', title: 'Questions', data: 'Ask us anything.' }, 'me')).details).toEqual({ url: 'https://example.test/faq', owner: 'Support' })
    await k.change(T, 'notes', 'faq', { details: { language: 'en' } }, 'me')
    expect((await doc('notes', 'faq')).details).toEqual({ language: 'en' })
    await k.change(T, 'notes', 'faq', { tags: ['help'] }, 'me')
    expect(await doc('notes', 'faq')).toMatchObject({ details: { language: 'en' }, tags: ['help'], version: 2 })
  })
})

describe('the state of a document, and indexing again', () => {
  const FEES = '# Fees\n\n## Card\n\nThe card fee is 5 euro.\n\n## Loan\n\nThe loan fee is 9 euro.'
  // without the everyday sentences that a base measures once for each embedding model
  const passagesSent = () => embedded.flat().filter((t) => /euro|9 to 5/.test(t)).length
  beforeAll(async () => {
    await k.create(T, { title: 'Bank' }, 'me')
    await k.add(T, 'bank', { id: 'fees', data: FEES }, 'me')
    await k.add(T, 'bank', { id: 'hours', title: 'Hours', data: 'We are open from 9 to 5.' }, 'me')
  })

  it('says what a document waits for', async () => {
    expect((await k.documents(T, 'bank')).map((d) => [d.id, d.passages, d.status])).toEqual([['fees', 2, 'ready'], ['hours', 1, 'ready']])
    await k.change(T, 'bank', 'hours', { enabled: false }, 'me')
    expect((await doc('bank', 'hours')).status).toBe('off')
    await k.change(T, 'bank', 'hours', { enabled: true }, 'me')
    await k.configure(T, 'bank', { settings: { embedding: { provider: 'compatible', model: 'stand-in' } } }, 'me')
    expect((await k.documents(T, 'bank')).map((d) => [d.status, d.withoutVector])).toEqual([['needs-vectors', 2], ['needs-vectors', 1]])
    await k.configure(T, 'bank', { settings: { context: 'writer' } }, 'me')
    // a document in one passage needs no line; the lines come first because they are part of what is embedded
    expect((await k.documents(T, 'bank')).map((d) => [d.status, d.withoutContext])).toEqual([['needs-context', 2], ['needs-vectors', 0]])
    await sql(`delete from knowledge_chunks where base = 'bank' and document_id = 'hours'`)
    expect((await doc('bank', 'hours')).status).toBe('empty')
  })

  it('indexes again: cuts from the kept text, then writes the lines and makes the vectors that are missing', async () => {
    embedded = []
    lines = []
    const r = await k.reindex(T, 'bank', {}, 'me')
    // the passage of "hours" was gone, so it is the one that changed; the two of "fees" came out as they were
    expect(r).toMatchObject({ documents: 2, passages: 3, changed: 1, context: { done: 2, empty: 0, left: 0 }, vectors: { done: 3, left: 0 }, warnings: [] })
    expect(lines).toHaveLength(2)
    expect(passagesSent()).toBe(3)
    expect((await k.documents(T, 'bank')).map((d) => d.status)).toEqual(['ready', 'ready'])
    // the vectors were made with the lines in them
    expect(embedded.flat().filter((t) => t.includes('About the fees of the bank.'))).toHaveLength(2)
  })

  it('asks no model when nothing changed', async () => {
    embedded = []
    lines = []
    expect(await k.reindex(T, 'bank', {}, 'me')).toMatchObject({ documents: 2, passages: 3, changed: 0, context: { done: 0, left: 0 }, vectors: { done: 0, left: 0, tokens: 0 } })
    expect([embedded, lines]).toEqual([[], []])
    // the same content again keeps what was made for it too
    await k.add(T, 'bank', { id: 'fees', data: FEES }, 'me')
    expect(await doc('bank', 'fees')).toMatchObject({ version: 1, withoutVector: 0, withoutContext: 0, status: 'ready' })
    expect((await k.search(T, 'bank', 'card fee', { methods: ['meaning'], least: 0 })).searched).toEqual(['meaning'])
  })

  it('makes again only what changed, for one document when one is named', async () => {
    // as if the passage of the loan had other words: its line and its vector are of the old words
    await sql(`update knowledge_chunks set text = 'Old words.' where base = 'bank' and document_id = 'fees' and n = 2`)
    await sql(`update knowledge_chunks set embedding = null, embedding_model = null where base = 'bank' and document_id = 'hours'`)
    embedded = []
    lines = []
    const r = await k.reindex(T, 'bank', { document: 'fees' }, 'me')
    expect(r).toMatchObject({ documents: 1, passages: 2, changed: 1, context: { done: 1, left: 0 }, vectors: { done: 1, left: 0 } })
    expect(lines).toHaveLength(1)
    expect(lines[0]!.prompt).toContain('<passage>\nThe loan fee is 9 euro.\n</passage>')
    expect(embedded.flat()).toHaveLength(1)
    // the other document was not asked for, and still waits
    expect((await k.documents(T, 'bank')).map((d) => [d.id, d.status])).toEqual([['fees', 'ready'], ['hours', 'needs-vectors']])
    await expect(k.reindex(T, 'bank', { document: 'nothing' }, 'me')).rejects.toThrow(/no document "nothing"/)
  })

  it('keeps the new cut when a model cannot be asked, and says what still waits', async () => {
    // another title is part of what was embedded, so the vectors of this document are made again
    await k.add(T, 'bank', { id: 'fees', title: 'Fees of 2027', data: FEES }, 'me')
    expect(await doc('bank', 'fees')).toMatchObject({ version: 1, withoutVector: 2, withoutContext: 0 })
    away = true
    const r = await k.reindex(T, 'bank', {}, 'me')
    away = false
    expect(r).toMatchObject({ documents: 2, passages: 3, changed: 0, vectors: { done: 0, left: 3 } })
    expect(r.warnings).toEqual(['The vectors were not all made: the provider is away'])
    expect(await k.reindex(T, 'bank', {}, 'me')).toMatchObject({ vectors: { done: 3, left: 0 }, warnings: [] })
  })

  it('is a plain cut for a base that uses no vectors and no lines', async () => {
    const before = (await sql(`select revision from knowledge_bases where name = 'notes'`))[0]!.revision
    const r = await k.reindex(T, 'notes', {}, 'me')
    expect(r).toMatchObject({ changed: 0, context: null, vectors: null, warnings: [] })
    expect(r.documents).toBe((await k.documents(T, 'notes')).length)
    // the base counts as changed, so that a search reads the passages again
    expect((await sql(`select revision from knowledge_bases where name = 'notes'`))[0]!.revision).toBeGreaterThan(before)
    expect((await sql(`select action from audit_log where target = 'notes' order by id desc limit 1`))[0]!.action).toBe('knowledge.reindex')
  })
})

describe('the id of a document', () => {
  it('is never dots alone, because it is part of the place where the file is kept', async () => {
    const before = (await k.documents(T, 'notes')).length
    for (const id of ['.', '..', '...']) await expect(k.add(T, 'notes', { id, title: 'Out', data: 'x' }, 'me')).rejects.toThrow('not dots alone')
    expect((await k.documents(T, 'notes')).length).toBe(before)
    // a dot inside a name is fine
    expect((await k.add(T, 'notes', { id: 'v1.2-notes', title: 'Dotted', data: 'A dot inside a name is fine.' }, 'me')).id).toBe('v1.2-notes')
  })
})
