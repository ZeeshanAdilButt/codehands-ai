import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MemoryDocuments, createPgliteDatabase, migrate } from '@ap/adapters'
import { KnowledgeStore, PureJsReader, applyDocumentMigrations } from '@ap/documents'
import type { DatabaseRoot } from '@ap/ports'

const T = 't1'
let root: DatabaseRoot
let k: KnowledgeStore

beforeAll(async () => {
  root = await createPgliteDatabase()
  await migrate(root)
  await applyDocumentMigrations(root)
  k = new KnowledgeStore({ root, documents: new MemoryDocuments(), reader: new PureJsReader() })
}, 60_000)
afterAll(() => root.close())

describe('a document kept before who added its content was recorded', () => {
  it('shows who added it and when from the old columns, and keeps that through later changes', async () => {
    await k.create(T, { title: 'Notes' }, 'me')
    await k.add(T, 'notes', { id: 'rates', data: 'The rate is 3 percent.' }, 'ann')
    const first = (await k.versions(T, 'notes', 'rates'))[0]!
    // as a row looks that an earlier version wrote
    await root.forTenant(T).query(`update knowledge_documents set content_at = null, content_by = null where base = 'notes'`)
    expect((await k.versions(T, 'notes', 'rates'))[0]).toMatchObject({ addedBy: 'ann', addedAt: first.addedAt })
    await new Promise((r) => setTimeout(r, 20))
    await k.change(T, 'notes', 'rates', { tags: ['money'] }, 'ben')
    await k.add(T, 'notes', { id: 'rates', data: 'The rate is 3 percent.' }, 'cem')
    expect((await k.versions(T, 'notes', 'rates'))[0]).toMatchObject({ addedBy: 'ann', addedAt: first.addedAt })
  })
})
