import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MemoryDocuments, createPgliteDatabase, migrate } from '@ap/adapters'
import { KnowledgeStore, PureJsReader, applyDocumentMigrations, type Embedder } from '@ap/documents'
import type { DatabaseRoot, Model, ModelRequest } from '@ap/ports'

/**
 * Review of versions and of indexing again. Every test here fails because of a defect; the lines marked "control"
 * pass and show that the set-up is right.
 */
const T = 't1'
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
let root: DatabaseRoot
let k: KnowledgeStore
/** Stands in for an embedding model. It keeps what it was sent. Ten tokens a text. */
let embedded: string[] = []
const embedder: Embedder = { embed: async (_c, texts) => { embedded.push(...texts); return { vectors: texts.map((t) => [t.length, 1, 0.5]), tokens: texts.length * 10 } } }
/** Stands in for the model that writes a line of context, at 0.001 a line. From its call number `awayFrom` on it cannot be reached. */
let lines: ModelRequest[] = []
let awayFrom = 0
const model: Model = { generate: async (r) => {
  lines.push(r)
  await wait(5)
  if (awayFrom && lines.length >= awayFrom) throw new Error('the model is away')
  const json = { context: 'About the fees of the bank.' }
  return { text: JSON.stringify(json), json, model: r.model, provider: 'x', tokensIn: 50, tokensOut: 5, costUsd: 0.001 }
} }
const sql = <R = Record<string, any>>(q: string, a: unknown[] = []) => root.forTenant(T).query<R & Record<string, any>>(q, a)
/** The passages of the fees document that the embedding model was sent. */
const passagesSent = () => embedded.filter((t) => /euro/.test(t)).length
/** Six parts under six headings: six passages, and each needs a line of context and a vector. */
const FEES = ['# Fees', ...[1, 2, 3, 4, 5, 6].map((i) => `## Part ${i}\n\nThe fee of part ${i} is ${i} euro.`)].join('\n\n')
const bank = async (name: string) => {
  await k.create(T, { title: name, name }, 'me')
  await k.add(T, name, { id: 'fees', data: FEES }, 'me')
  await k.configure(T, name, { settings: { context: 'writer', embedding: { provider: 'compatible', model: 'stand-in' } } }, 'me')
  lines = []
  embedded = []
}

beforeAll(async () => {
  root = await createPgliteDatabase()
  await migrate(root)
  await applyDocumentMigrations(root)
  k = new KnowledgeStore({ root, documents: new MemoryDocuments(), reader: new PureJsReader(), embedder, model: () => model })
}, 60_000)
afterAll(() => root.close())

describe('review: versions of a document', () => {
  it('keeps who added a content and when, whatever is done to the document afterwards', async () => {
    await k.create(T, { title: 'Notes' }, 'me')
    await k.add(T, 'notes', { id: 'rates', title: 'Rates', data: 'The rate is 3 percent.' }, 'ann')
    const first = (await k.versions(T, 'notes', 'rates'))[0]!
    expect(first).toMatchObject({ version: 1, current: true, addedBy: 'ann' })
    // a tag is not content: no version is made, and version 1 is still what ann added
    await wait(30)
    await k.change(T, 'notes', 'rates', { tags: ['money'] }, 'ben')
    const tagged = (await k.versions(T, 'notes', 'rates'))[0]!
    // the same content sent again makes no version either
    await wait(30)
    await k.add(T, 'notes', { id: 'rates', title: 'Rates', data: 'The rate is 3 percent.' }, 'cem')
    const again = (await k.versions(T, 'notes', 'rates'))[0]!
    // control: no version was made by either
    expect([tagged.version, again.version]).toEqual([1, 1])
    // other content: version 1 becomes an earlier version, kept with who added it and when
    await k.add(T, 'notes', { id: 'rates', title: 'Rates', data: 'The rate is 4 percent.' }, 'dan')
    const kept = (await k.versions(T, 'notes', 'rates')).find((v) => v.version === 1)!
    expect({ afterTag: tagged.addedAt, afterSame: [again.addedBy, again.addedAt], kept: [kept.addedBy, kept.addedAt] }, 'version 1 is shown as added later, and by somebody who only sent the same content again')
      .toEqual({ afterTag: first.addedAt, afterSame: ['ann', first.addedAt], kept: ['ann', first.addedAt] })
  })
})

describe('review: indexing again', () => {
  it('says what was written and paid when the model for the lines fails half way', async () => {
    await bank('half')
    // the first line is written, and the model is away from its third call on: the four that are asked together all fail
    awayFrom = 3
    const r = await k.reindex(T, 'half', {}, 'me')
    awayFrom = 0
    const written = (await sql(`select count(*)::int as n from knowledge_chunks where base = 'half' and context_model = 'writer'`))[0]!.n
    const [b] = await sql(`select context_usd from knowledge_bases where name = 'half'`)
    // control: one line is kept, the collection counts its price, and the result says that five still wait
    expect([written, b!.context_usd]).toEqual([1, 0.001])
    expect(r.warnings).toEqual(['The lines of context were not all written: the model is away'])
    expect(r.context!.left).toBe(5)
    expect({ done: r.context!.done, costUsd: r.context!.costUsd }, 'the result says that no line was written and nothing was spent').toEqual({ done: 1, costUsd: 0.001 })
  })

  it('makes each vector once: not for passages that still wait for their line', async () => {
    await bank('twice-paid')
    awayFrom = 3
    const first = await k.reindex(T, 'twice-paid', {}, 'me')
    awayFrom = 0
    // control: five passages still wait for a line, which is part of what is embedded
    expect(first.context!.left).toBe(5)
    const second = await k.reindex(T, 'twice-paid', {}, 'me')
    expect(second).toMatchObject({ context: { done: 5, left: 0 }, vectors: { left: 0 }, warnings: [] })
    // six passages. Eleven were sent: the five without a line were embedded in the first call and again in the second
    expect(passagesSent(), 'passages sent to the embedding model over both calls').toBe(6)
  })

  it('asks the model once for each line when it is called twice at the same time', async () => {
    await bank('at-once')
    const [a, b] = await Promise.all([k.reindex(T, 'at-once', {}, 'ann'), k.reindex(T, 'at-once', {}, 'ben')])
    // control: both calls end well and the passages are there once
    expect([a.warnings, b.warnings]).toEqual([[], []])
    expect((await sql(`select count(*)::int as n from knowledge_chunks where base = 'at-once'`))[0]!.n).toBe(6)
    // six lines are needed. Twelve were asked and paid for, and each call says that it wrote six
    expect(lines.length, 'calls of the model that writes the lines').toBe(6)
  })
})
