import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MemoryDocuments, createPgliteDatabase, migrate } from '@ap/adapters'
import { KnowledgeStore, PureJsReader, applyDocumentMigrations, type BenchSettings, type Embedder } from '@ap/documents'
import type { DatabaseRoot } from '@ap/ports'

const T = 't1'
let root: DatabaseRoot
let k: KnowledgeStore
/** From this call on the embedding model cannot be reached. 0: it always can. */
let awayFrom = 0
let calls = 0
/** Stands in for an embedding model. Ten tokens a text. */
const embedder: Embedder = { embed: async (_c, texts) => {
  if (awayFrom && ++calls >= awayFrom) throw new Error('the provider is away')
  return { vectors: texts.map((t) => [t.length, 1]), tokens: texts.length * 10 }
} }
const MEANING: BenchSettings = { search: { methods: ['meaning'] } }

beforeAll(async () => {
  root = await createPgliteDatabase()
  await migrate(root)
  await applyDocumentMigrations(root)
  k = new KnowledgeStore({ root, documents: new MemoryDocuments(), reader: new PureJsReader(), embedder })
  await k.create(T, { title: 'Vault' }, 'me')
  await k.add(T, 'vault', { id: 'fee', data: 'The card fee is 5 euro.' }, 'me')
  await k.addQuestion(T, 'vault', { question: 'card fee', documents: ['fee'] })
  await k.configure(T, 'vault', { settings: { embedding: { provider: 'compatible', model: 'stand-in' } } }, 'me')
  await k.embed(T, 'vault')
}, 60_000)
afterAll(() => root.close())

describe('a test bench run that stops', () => {
  it('counts the tokens that were sent before the stop, and says which side it was', async () => {
    const before = (await k.get(T, 'vault')).embeddedTokens
    // side A sends its one question, and the model is away when side B sends its own
    calls = 0
    awayFrom = 2
    await expect(k.bench(T, 'vault', { a: MEANING, b: MEANING, by: 'me' })).rejects.toThrow(/Side B: the embedding model could not be used.*the provider is away/)
    awayFrom = 0
    expect((await k.get(T, 'vault')).embeddedTokens).toBe(before + 10)
  })
})
