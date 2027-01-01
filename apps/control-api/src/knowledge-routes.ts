import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { BadRequestError } from '@ap/core'
import { contextWork, CHUNK_WAYS, EMBEDDING_PROVIDERS, SEARCH_METHODS, STRICTNESS } from '@ap/documents'
import { OPENAI_EMBEDDINGS } from './embeddings.ts'
import type { Platform } from './platform.ts'
import type { RouteKit } from './quality-routes.ts'

const Chunk = z.object({ by: z.enum(CHUNK_WAYS), size: z.number().int().min(100).max(8000), overlap: z.number().int().min(0).max(2000) })
const ModelName = z.string().trim().min(1).max(200)
const Search = z.object({ methods: z.array(z.enum(SEARCH_METHODS)).min(1), take: z.number().int().min(1).max(20), candidates: z.number().int().min(1).max(200), perDocument: z.number().int().min(1).max(20), strictness: z.enum(STRICTNESS), rerank: ModelName.nullable() })
const Embedding = z.object({ provider: z.enum(EMBEDDING_PROVIDERS), model: z.string().trim().min(1).max(200) })
const Quote = z.object({ document: z.string().max(80), text: z.string().min(1).max(2000), grade: z.union([z.literal(1), z.literal(2)]).optional() })
const Tags = z.array(z.string().max(60)).max(20)
const NewDocument = z.object({
  id: z.string().max(80).optional(), title: z.string().max(200).optional(), tags: Tags.optional(),
  filename: z.string().max(255).optional(), contentType: z.string().max(200).optional(),
  data: z.string().min(1), encoding: z.literal('base64').optional(),
})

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

  app.get('/v1/knowledge', async (c: Context<E>) => c.json(await s.list(k.t(c))))
  app.post('/v1/knowledge', async (c: Context<E>) => c.json(await s.create(k.t(c), await k.json(c, z.object({ title: z.string().max(200), name: z.string().max(60).optional() })), c.get('actor')), 201))
  app.get(at, async (c: Context<E>) => {
    const ready = Object.fromEntries(await Promise.all(p.chatProviders.filter((x) => x.id !== 'deepseek').map(async (x) => { const v = await x.configuration(); return [x.id, !!v.baseUrl && (x.id !== 'openai' || !!v.apiKey)] as const })))
    const documentList = await s.documents(k.t(c), q(c, 'base'))
    return c.json({ ...(await s.get(k.t(c), q(c, 'base'))), documentList, contextWork: contextWork(documentList.filter((d) => d.enabled)), usedBy: await usedBy(k.t(c), q(c, 'base')), embeddings: { ready, openai: OPENAI_EMBEDDINGS } })
  })
  app.patch(at, async (c: Context<E>) => {
    const b = await k.json(c, z.object({ title: z.string().max(200).optional(), settings: z.object({ chunk: Chunk.partial().optional(), search: Search.partial().optional(), embedding: Embedding.nullable().optional(), context: ModelName.nullable().optional() }).optional() }))
    return c.json(await s.configure(k.t(c), q(c, 'base'), b, c.get('actor')))
  })
  app.delete(at, async (c: Context<E>) => { await s.remove(k.t(c), q(c, 'base'), c.get('actor')); return c.json({ ok: true }) })

  app.post(`${at}/documents`, async (c: Context<E>) => {
    const { encoding, data, ...b } = await k.json(c, NewDocument)
    const bytes = encoding ? new Uint8Array(Buffer.from(data, 'base64')) : data
    if (!bytes.length) throw new BadRequestError('The file is empty.')
    return c.json(await s.add(k.t(c), q(c, 'base'), { ...b, data: bytes }, c.get('actor')), 201)
  })
  app.get(`${at}/documents/:id`, async (c: Context<E>) => c.json(await s.document(k.t(c), q(c, 'base'), q(c, 'id'))))
  // what other settings would give, before they are used
  app.post(`${at}/documents/:id/preview`, async (c: Context<E>) => c.json(await s.document(k.t(c), q(c, 'base'), q(c, 'id'), await k.json(c, Chunk))))
  app.patch(`${at}/documents/:id`, async (c: Context<E>) => {
    await s.change(k.t(c), q(c, 'base'), q(c, 'id'), await k.json(c, z.object({ title: z.string().max(200).optional(), tags: Tags.optional(), enabled: z.boolean().optional() })), c.get('actor'))
    return c.json({ ok: true })
  })
  app.delete(`${at}/documents/:id`, async (c: Context<E>) => { await s.drop(k.t(c), q(c, 'base'), q(c, 'id'), c.get('actor')); return c.json({ ok: true }) })
  app.post(`${at}/vectors`, async (c: Context<E>) => c.json(await s.embed(k.t(c), q(c, 'base'), c.req.raw.signal)))

  app.post(`${at}/context`, async (c: Context<E>) => c.json(await s.describe(k.t(c), q(c, 'base'), { signal: c.req.raw.signal })))

  app.post(`${at}/search`, async (c: Context<E>) => {
    const { question, tags, settings } = await k.json(c, z.object({ question: z.string().min(1).max(10_000), tags: Tags.optional(), settings: Search.partial().optional() }))
    return c.json(await s.search(k.t(c), q(c, 'base'), question, { ...settings, tags, signal: c.req.raw.signal }))
  })
  app.get(`${at}/questions`, async (c: Context<E>) => c.json(await s.questions(k.t(c), q(c, 'base'))))
  app.post(`${at}/questions`, async (c: Context<E>) => c.json(await s.addQuestion(k.t(c), q(c, 'base'), await k.json(c, z.object({ question: z.string().min(1).max(4000), documents: z.array(z.string()).max(50), quotes: z.array(Quote).max(10).optional() }))), 201))
  app.delete(`${at}/questions/:id`, async (c: Context<E>) => c.json(await s.dropQuestion(k.t(c), q(c, 'base'), Number(q(c, 'id')) || 0)))
  app.post(`${at}/compare`, async (c: Context<E>) => c.json(await s.compare(k.t(c), q(c, 'base'), { ...(await k.json(c, z.object({ rerank: ModelName.optional() }))), signal: c.req.raw.signal })))
}
