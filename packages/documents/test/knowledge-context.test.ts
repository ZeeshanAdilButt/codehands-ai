import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MemoryDocuments, createPgliteDatabase, migrate } from '@ap/adapters'
import { DEFAULT_SETTINGS, KnowledgeStore, PureJsReader, applyDocumentMigrations, contextWork, type Embedder } from '@ap/documents'
import { withPaid } from '@ap/core'
import type { DatabaseRoot, Model, ModelRequest } from '@ap/ports'
import { around } from '../src/knowledge/context.ts'

describe('what a model reads to place a passage', () => {
  it('is the whole of a short document, and a stretch of a long one that many passages share', () => {
    expect(around('short', 2)).toBe('short')
    const long = Array.from({ length: 10_000 }, (_, i) => `word${i} `).join('')
    const a = around(long, 50_000)
    expect(a).toBe(around(long, 60_000))
    expect(a.startsWith('word0 ')).toBe(true)
    expect(a).toContain(long.slice(60_000, 60_100))
    expect(a.length).toBeLessThan(30_000)
  })
  it('is told before it is paid for, and costs nothing for a document in one passage', () => {
    expect(contextWork([{ characters: 500, passages: 1 }])).toEqual({ calls: 0, tokensIn: 0, tokensOut: 0 })
    const w = contextWork([{ characters: 4000, passages: 4 }, { characters: 500, passages: 1 }])
    expect(w).toMatchObject({ calls: 4, tokensOut: 240 })
    expect(w.tokensIn).toBe(5900)
  })
})

describe('a line of context for each passage', () => {
  let root: DatabaseRoot
  let k: KnowledgeStore
  let asked: ModelRequest[] = []
  let embedded: string[] = []
  let answer: (r: ModelRequest) => unknown
  const model: Model = { generate: async (r) => { asked.push(r); const json = await answer(r); return { text: JSON.stringify(json), json, model: r.model, provider: 'x', tokensIn: 100, tokensOut: 10, costUsd: 0.001 } } }
  const embedder: Embedder = { embed: async (_c, texts) => { embedded.push(...texts); return { vectors: texts.map((t) => (/overdraft/.test(t) ? [1, 0] : [0, 1])), tokens: texts.length } } }
  const text = '# Fees\n\n## First\n\nIt is then refunded in full.\n\n## Second\n\nIt is never refunded.'
  const overdraft = (r: ModelRequest) => ({ context: /<passage>\nIt is then/.test(r.prompt) ? 'About the  overdraft fee.\n' : 'About the card fee.' })
  const hits = async (q: string) => (await k.search('t1', 'help', q, { methods: ['keyword'] })).passages.map((p) => p.id)
  beforeAll(async () => {
    root = await createPgliteDatabase()
    await migrate(root)
    await applyDocumentMigrations(root)
    k = new KnowledgeStore({ root, documents: new MemoryDocuments(), reader: new PureJsReader(), embedder, model: () => model })
    await k.create('t1', { title: 'Help' }, 'me')
    await k.add('t1', 'help', { title: 'Fees', data: text }, 'me')
    await k.add('t1', 'help', { title: 'Hours', data: 'Open from 9 to 5.' }, 'me')
  }, 60_000)
  afterAll(() => root.close())
  beforeEach(() => { asked = []; embedded = []; answer = overdraft })

  it('is off until a model is chosen', async () => {
    expect(DEFAULT_SETTINGS.context).toBeNull()
    expect(await k.get('t1', 'help')).toMatchObject({ withoutContext: 0, settings: { context: null } })
    await expect(k.describe('t1', 'help')).rejects.toThrow(/Choose a model/)
    expect(asked).toEqual([])
  })
  it('makes a passage findable by words that only the line has, and never hands the line over', async () => {
    expect(await hits('overdraft')).toEqual([])
    await k.configure('t1', 'help', { settings: { context: 'writer' } }, 'me')
    expect((await k.get('t1', 'help')).withoutContext).toBe(2)
    expect(await k.describe('t1', 'help')).toEqual({ done: 2, empty: 0, left: 0, tokens: 220, costUsd: 0.002 })
    // the document comes first and is the same for both, so a provider can cache it
    expect(asked.map((r) => r.prompt.slice(0, r.cachePrefixChars))).toEqual([asked[0]!.prompt.slice(0, asked[0]!.cachePrefixChars), asked[0]!.prompt.slice(0, asked[0]!.cachePrefixChars)])
    expect(asked[0]!.prompt.slice(0, asked[0]!.cachePrefixChars)).toContain('It is never refunded.')
    const r = await k.search('t1', 'help', 'overdraft', { methods: ['keyword'] })
    expect(r.passages[0]).toMatchObject({ id: 'fees#1', text: 'It is then refunded in full.' })
    expect(JSON.stringify(r)).not.toMatch(/overdraft/)
    expect(await k.get('t1', 'help')).toMatchObject({ withoutContext: 0, contextTokens: 220, contextUsd: 0.002 })
    // where a person looks at the document, the line stands beside the passage, not in it
    expect((await k.document('t1', 'help', 'fees')).chunks.map((c) => [c.text, c.context])).toEqual([['It is then refunded in full.', 'About the overdraft fee.'], ['It is never refunded.', 'About the card fee.']])
  })
  it('a model that sorts again does not see it either', async () => {
    answer = () => ({ none: false, order: ['fees#1'] })
    await k.search('t1', 'help', 'overdraft', { rerank: 'sorter' })
    expect(asked).toHaveLength(1)
    expect(asked[0]!.prompt.replace(/<question>[\s\S]*<\/question>/, '')).not.toMatch(/overdraft/)
  })
  it('is part of what is embedded, and a vector made without it is made again', async () => {
    await k.configure('t1', 'help', { settings: { context: null, embedding: { provider: 'openai', model: 'm' } } }, 'me')
    await k.embed('t1', 'help')
    expect(embedded.some((t) => /overdraft/.test(t))).toBe(false)
    embedded = []
    await k.configure('t1', 'help', { settings: { context: 'writer' } }, 'me')
    // the lines were kept, so nobody is asked for them again
    expect(await k.get('t1', 'help')).toMatchObject({ withoutContext: 0, withoutVector: 2 })
    await k.embed('t1', 'help')
    expect(embedded).toEqual(['Fees > Fees > First\nAbout the overdraft fee.\nIt is then refunded in full.', 'Fees > Fees > Second\nAbout the card fee.\nIt is never refunded.'])
    expect((await k.get('t1', 'help')).withoutVector).toBe(0)
  })
  it('compare shows what the lines are worth for search by words', async () => {
    await k.addQuestion('t1', 'help', { question: 'overdraft', documents: ['fees'] })
    const r = await k.compare('t1', 'help')
    const words = r.ways.filter((w) => w.chunk.by === 'headings' && w.methods.join() === 'keyword,fuzzy')
    expect(words.map((w) => [w.context, w.recall])).toEqual([[true, 1], [false, 0]])
    expect(r.ways.filter((w) => w.chunk.by !== 'headings').every((w) => !w.context)).toBe(true)
    expect(asked).toEqual([])
  })
  it('goes on where it stopped, keeps what was paid for, and loses the line of a passage that is cut again', async () => {
    await k.add('t1', 'help', { title: 'Fees', data: `${text}\n\n## Third\n\nAsk the desk.` }, 'me')
    expect((await k.get('t1', 'help')).withoutContext).toBe(3)
    expect(await hits('overdraft')).toEqual([])
    answer = (r) => { if (/<passage>\nAsk/.test(r.prompt)) throw new Error('the provider is away'); return overdraft(r) }
    await expect(k.describe('t1', 'help')).rejects.toThrow('the provider is away')
    expect((await k.get('t1', 'help')).withoutContext).toBe(1)
    expect(await hits('overdraft')).toEqual(['fees#1'])
    asked = []
    answer = () => 'no idea'
    expect(await k.describe('t1', 'help')).toMatchObject({ done: 1, empty: 1, left: 0 })
    expect(asked).toHaveLength(1)
    expect((await k.document('t1', 'help', 'fees')).chunks[2]).not.toHaveProperty('context')
  })
  it('reads a knowledge base that was saved before these settings existed', async () => {
    await k.create('t1', { title: 'Before' }, 'me')
    await k.add('t1', 'before', { title: 'Fees', data: text }, 'me')
    await k.addQuestion('t1', 'before', { question: 'refunded', documents: ['fees'] })
    await k.configure('t1', 'before', { settings: { embedding: { provider: 'openai', model: 'm' } } }, 'me')
    const db = root.forTenant('t1')
    await db.query(`update knowledge_bases set settings = (settings - 'context') #- '{search,rerank}' where name = 'before'`)
    expect((await db.query(`select settings from knowledge_bases where name = 'before'`))[0]!.settings).not.toHaveProperty('context')
    expect(await k.embed('t1', 'before')).toMatchObject({ done: 2, left: 0 })
    expect(await k.get('t1', 'before')).toMatchObject({ withoutContext: 0, withoutVector: 0, settings: { context: null, search: { rerank: null } } })
    expect((await k.search('t1', 'before', 'refunded')).found).toBe(true)
    expect((await k.compare('t1', 'before')).ways.find((w) => w.current)).toMatchObject({ recall: 1, context: false, rerank: null })
    expect((await k.document('t1', 'before', 'fees')).chunks).toHaveLength(2)
    expect((await k.configure('t1', 'before', { title: 'Older' }, 'me')).withoutVector).toBe(0)
    expect(asked).toEqual([])
  })
  it('asks nothing for a document that is switched off', async () => {
    await k.add('t1', 'help', { title: 'Old', data: text }, 'me')
    await k.change('t1', 'help', 'old', { enabled: false }, 'me')
    expect((await k.get('t1', 'help')).withoutContext).toBe(0)
    expect(await k.describe('t1', 'help')).toMatchObject({ done: 0, left: 0 })
    expect(asked).toEqual([])
  })
  it('counts the money of a call that was paid and then failed', async () => {
    await k.create('t1', { title: 'Paid' }, 'me')
    await k.add('t1', 'paid', { title: 'Fees', data: text }, 'me')
    await k.configure('t1', 'paid', { settings: { context: 'writer' } }, 'me')
    answer = (r) => { if (/<passage>\nIt is never/.test(r.prompt)) throw withPaid(new Error('the judge gave no answer'), { costUsd: 0.5, tokensIn: 700, tokensOut: 30 }); return overdraft(r) }
    await expect(k.describe('t1', 'paid')).rejects.toThrow('the judge gave no answer')
    const b = await k.get('t1', 'paid')
    expect(b).toMatchObject({ withoutContext: 1, contextTokens: 110 + 730 })
    expect(b.contextUsd).toBeCloseTo(0.501, 10)
  })
})
