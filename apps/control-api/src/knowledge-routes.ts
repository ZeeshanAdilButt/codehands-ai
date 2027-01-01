import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { BadRequestError } from '@ap/core'
import { contextWork, CHUNK_WAYS, EMBEDDING_PROVIDERS, READERS, RERANK_MODES, SEARCH_METHODS, STRICTNESS } from '@ap/documents'
import { can, type Role } from '@ap/services'
import { HttpError } from './context.ts'
import { OPENAI_EMBEDDINGS } from './embeddings.ts'
import type { Platform } from './platform.ts'
import type { RouteKit } from './quality-routes.ts'

// the schemas below that are exported are shared with the routes for other products (external-routes.ts)
export const Chunk = z.object({ by: z.enum(CHUNK_WAYS), size: z.number().int().min(100).max(8000), overlap: z.number().int().min(0).max(2000) })
const ModelName = z.string().trim().min(1).max(200)
export const Search = z.object({
  methods: z.array(z.enum(SEARCH_METHODS)).min(1), take: z.number().int().min(1).max(20), candidates: z.number().int().min(1).max(200), perDocument: z.number().int().min(1).max(20), strictness: z.enum(STRICTNESS), rerank: ModelName.nullable(),
  // the lowest match that still counts, from 0 to 1. null takes it away, and the strictness decides again
  least: z.number().min(0).max(1).nullable(),
  rerankMode: z.enum(RERANK_MODES),
})
const Embedding = z.object({ provider: z.enum(EMBEDDING_PROVIDERS), model: z.string().trim().min(1).max(200) })
const Quote = z.object({ document: z.string().max(80), text: z.string().min(1).max(2000), grade: z.union([z.literal(1), z.literal(2)]).optional() })
export const Tags = z.array(z.string().max(60)).max(20)
/** Short facts about a base or a document, such as its owner or the date it is valid from. The store checks how many and how long. */
export const Details = z.record(z.string(), z.string())
export const NewDocument = z.object({
  id: z.string().max(80).optional(), title: z.string().max(200).optional(), tags: Tags.optional(),
  filename: z.string().max(255).optional(), contentType: z.string().max(200).optional(),
  data: z.string().min(1), encoding: z.literal('base64').optional(), details: Details.optional(),
})
/** What a document was sent as: its text as it is, or the bytes of a file that came in base64. */
export function documentData(sent: { data: string; encoding?: 'base64' }): Uint8Array | string {
  const bytes = sent.encoding ? new Uint8Array(Buffer.from(sent.data, 'base64')) : sent.data
  if (!bytes.length) throw new BadRequestError('The file is empty.')
  return bytes
}
/** Whose a base is and who may reach it. Each part can be sent alone. */
const Ownership = {
  customer: z.string().max(120).nullable().optional(),
  access: z.object({ workflows: z.array(z.string().max(120)).max(200).nullable(), readers: z.enum(READERS) }).partial().optional(),
  details: Details.optional(),
  api: z.boolean().optional(),
}
/** One side of the test bench: what it sets other than the base does. */
const Side = z.object({ chunk: Chunk.partial().optional(), search: Search.partial().optional() })

/**
 * May this role open a collection of documents? One that is kept to builders asks for the permission to build. With the
 * roles of today everyone who may read the platform may also build, so this refuses nobody yet. It is here for a role
 * that reads and does not build.
 */
export const mayOpen = (access: { readers: string }, role: string): boolean => access.readers !== 'builders' || can(role as Role, 'build.write')

/** The documents a workspace answers from, how they are cut and searched, and questions to test that with. See docs/knowledge.md. */
export function mountKnowledge<E extends { Variables: { tenant: string; role: string; actor: string } }>(app: Hono<E>, p: Platform, k: Pick<RouteKit<E>, 't' | 'json'>) {
  const s = p.knowledge
  const q = (c: Context<E>, name: string) => c.req.param(name)!
  const at = '/v1/knowledge/:base'

  /** The boxes of what is deployed (live, canary, staging, draft) that search this base. */
  const usedBy = async (tenant: string, base: string) => {
    const out = new Map<string, { workflow: string; label: string }>()
    const db = p.root.forTenant(tenant)
    for (const { workflow, bundle_id: id } of await db.query<{ workflow: string; bundle_id: string }>('select distinct workflow, bundle_id from bundle_labels order by workflow')) {
      const bundle = await p.services.deployments.get(tenant, id)
      if (!bundle) continue
      const registry = await p.componentsOf(tenant, bundle)
      for (const [node, n] of Object.entries(bundle.ir.nodes)) {
        const comp = registry.get(n.use)
        if (!comp?.tools?.includes('search-knowledge')) continue
        const config = comp.config?.safeParse({ ...(n.config ?? {}), ...(bundle.tuning.nodeConfig[node] ?? {}) })
        if ((config?.data as { base?: string } | undefined)?.base === base) out.set(`${workflow} ${node}`, { workflow, label: (n as { label?: string }).label ?? node })
      }
    }
    return [...out.values()]
  }

  /** Each route that reads a base asks this first: a base kept to builders answers 403 to anyone else, and says nothing of what is in it. */
  const open = async (c: Context<E>) => {
    const b = await s.ownership(k.t(c), q(c, 'base'))
    if (!mayOpen(b.access, c.get('role'))) throw new HttpError(403, 'This collection of documents is open to builders only.')
  }
  /** The number of a version. What is no number is 0, which no version has. */
  const nth = (c: Context<E>) => { const v = Number(q(c, 'n')); return Number.isInteger(v) && v > 0 ? v : 0 }

  app.get('/v1/knowledge', async (c: Context<E>) => c.json(await s.list(k.t(c))))
  app.post('/v1/knowledge', async (c: Context<E>) => c.json(await s.create(k.t(c), await k.json(c, z.object({ title: z.string().max(200), name: z.string().max(60).optional(), ...Ownership })), c.get('actor')), 201))
  app.get(at, async (c: Context<E>) => {
    await open(c)
    const ready = Object.fromEntries(await Promise.all(p.chatProviders.filter((x) => x.id !== 'deepseek').map(async (x) => { const v = await x.configuration(); return [x.id, !!v.baseUrl && (x.id !== 'openai' || !!v.apiKey)] as const })))
    const documentList = await s.documents(k.t(c), q(c, 'base'))
    return c.json({ ...(await s.get(k.t(c), q(c, 'base'))), documentList, contextWork: contextWork(documentList.filter((d) => d.enabled)), usedBy: await usedBy(k.t(c), q(c, 'base')), embeddings: { ready, openai: OPENAI_EMBEDDINGS } })
  })
  app.patch(at, async (c: Context<E>) => {
    const b = await k.json(c, z.object({ title: z.string().max(200).optional(), settings: z.object({ chunk: Chunk.partial().optional(), search: Search.partial().optional(), embedding: Embedding.nullable().optional(), context: ModelName.nullable().optional() }).optional(), ...Ownership }))
    return c.json(await s.configure(k.t(c), q(c, 'base'), b, c.get('actor')))
  })
  app.delete(at, async (c: Context<E>) => { await s.remove(k.t(c), q(c, 'base'), c.get('actor')); return c.json({ ok: true }) })

  app.post(`${at}/documents`, async (c: Context<E>) => {
    const { encoding, data, ...b } = await k.json(c, NewDocument)
    return c.json(await s.add(k.t(c), q(c, 'base'), { ...b, data: documentData({ data, encoding }) }, c.get('actor')), 201)
  })
  app.get(`${at}/documents/:id`, async (c: Context<E>) => { await open(c); return c.json(await s.document(k.t(c), q(c, 'base'), q(c, 'id'))) })
  // what other settings would give, before they are used
  app.post(`${at}/documents/:id/preview`, async (c: Context<E>) => { await open(c); return c.json(await s.document(k.t(c), q(c, 'base'), q(c, 'id'), await k.json(c, Chunk))) })
  app.patch(`${at}/documents/:id`, async (c: Context<E>) => {
    await s.change(k.t(c), q(c, 'base'), q(c, 'id'), await k.json(c, z.object({ title: z.string().max(200).optional(), tags: Tags.optional(), enabled: z.boolean().optional(), details: Details.optional() })), c.get('actor'))
    return c.json({ ok: true })
  })
  app.delete(`${at}/documents/:id`, async (c: Context<E>) => { await s.drop(k.t(c), q(c, 'base'), q(c, 'id'), c.get('actor')); return c.json({ ok: true }) })

  // the earlier contents of a document: the list, one of them with its text, and making one the content in use again
  app.get(`${at}/documents/:id/versions`, async (c: Context<E>) => { await open(c); return c.json(await s.versions(k.t(c), q(c, 'base'), q(c, 'id'))) })
  app.get(`${at}/documents/:id/versions/:n`, async (c: Context<E>) => { await open(c); return c.json(await s.version(k.t(c), q(c, 'base'), q(c, 'id'), nth(c))) })
  app.post(`${at}/documents/:id/versions/:n/restore`, async (c: Context<E>) => c.json(await s.restore(k.t(c), q(c, 'base'), q(c, 'id'), nth(c), c.get('actor'))))
  // cuts again, and makes the lines of context and the vectors that are missing: for one document, or for the whole base
  app.post(`${at}/reindex`, async (c: Context<E>) => {
    const { document } = await k.json(c, z.object({ document: z.string().min(1).max(80).optional() }))
    return c.json(await s.reindex(k.t(c), q(c, 'base'), { document, signal: c.req.raw.signal }, c.get('actor')))
  })
  app.post(`${at}/vectors`, async (c: Context<E>) => c.json(await s.embed(k.t(c), q(c, 'base'), c.req.raw.signal)))

  app.post(`${at}/context`, async (c: Context<E>) => c.json(await s.describe(k.t(c), q(c, 'base'), { signal: c.req.raw.signal })))

  app.post(`${at}/search`, async (c: Context<E>) => {
    const { question, tags, settings } = await k.json(c, z.object({ question: z.string().min(1).max(10_000), tags: Tags.optional(), settings: Search.partial().optional() }))
    return c.json(await s.search(k.t(c), q(c, 'base'), question, { ...settings, tags, signal: c.req.raw.signal }))
  })
  app.get(`${at}/questions`, async (c: Context<E>) => { await open(c); return c.json(await s.questions(k.t(c), q(c, 'base'))) })
  app.post(`${at}/questions`, async (c: Context<E>) => c.json(await s.addQuestion(k.t(c), q(c, 'base'), await k.json(c, z.object({ question: z.string().min(1).max(4000), documents: z.array(z.string()).max(50), quotes: z.array(Quote).max(10).optional() }))), 201))
  app.delete(`${at}/questions/:id`, async (c: Context<E>) => c.json(await s.dropQuestion(k.t(c), q(c, 'base'), Number(q(c, 'id')) || 0)))
  app.post(`${at}/compare`, async (c: Context<E>) => c.json(await s.compare(k.t(c), q(c, 'base'), { ...(await k.json(c, z.object({ rerank: ModelName.optional() }))), signal: c.req.raw.signal })))

  // the test bench: the saved questions under two settings side by side, and the runs that were kept
  app.post(`${at}/bench`, async (c: Context<E>) => {
    const b = await k.json(c, z.object({ a: Side, b: Side, save: z.boolean().optional() }))
    return c.json(await s.bench(k.t(c), q(c, 'base'), { ...b, by: c.get('actor'), signal: c.req.raw.signal }))
  })
  app.get(`${at}/bench`, async (c: Context<E>) => { await open(c); return c.json(await s.benchRuns(k.t(c), q(c, 'base'))) })
}
