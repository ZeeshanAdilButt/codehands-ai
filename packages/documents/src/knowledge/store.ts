import { createHash } from 'node:crypto'
import { BadRequestError, BudgetExceeded, ConflictError, NotFoundError, PolicyBlocked, paidOf } from '@ap/core'
import type { Database, DatabaseRoot, Documents, KnowledgeAnswer, KnowledgePassage, KnowledgeReader, Model, ToolScope } from '@ap/ports'
import type { DocumentReader } from '../types.ts'
import { chunkText, type SourceText } from './chunk.ts'
import { placeInWords, stretchOf } from './context.ts'
import { readForKnowledge } from './read.ts'
import { sortAgain, type Sorted } from './rerank.ts'
import { flat, mean, ndcgAt, placeOf, recallAt, type RightSource } from './scores.ts'
import { STRANGERS, PassageIndex, order, pick, unit, type Ranked } from './search.ts'
import { CHUNK_WAYS, DEFAULT_SETTINGS, SEARCH_METHODS, type Chunk, type ChunkSettings, type Embedder, type EmbeddingChoice, type KnowledgeSettings, type RerankMode, type SearchMethod, type SearchSettings } from './types.ts'

export interface KnowledgeDocument {
  id: string
  title: string
  filename: string | null
  tags: string[]
  /** Off: kept, and never found. */
  enabled: boolean
  characters: number
  passages: number
  /** Passages without a vector of the chosen model. */
  withoutVector: number
  warnings: string[]
  addedBy: string | null
  updatedAt: string
  /** Passages that wait for a line of context of the chosen model. */
  withoutContext: number
  /** 1 for the first content, and one more each time other content is kept under the same id. */
  version: number
  /** Free details. A `url` is the link that a customer is shown for a source. */
  details: Record<string, string>
  /** Of the text as it was read, in UTF-8. The same hash means the same content. */
  sha256: string
  status: DocumentStatus
}
/**
 * `off`: kept and never found. `empty`: no passages. `needs-context`: passages wait for a line of context.
 * `needs-vectors`: passages have no vector of the chosen model. `ready`: searched in every way the base uses.
 */
export const DOCUMENT_STATUS = ['ready', 'off', 'empty', 'needs-vectors', 'needs-context'] as const
export type DocumentStatus = (typeof DOCUMENT_STATUS)[number]
/** One content a document has or had. `current`: the one that is searched. */
export interface DocumentVersion {
  version: number
  current: boolean
  title: string
  filename: string | null
  characters: number
  sha256: string
  addedBy: string | null
  addedAt: string
}
export const READERS = ['everyone', 'builders'] as const
export interface KnowledgeAccess {
  /** The workflows that may search it. Null: every workflow of the workspace. */
  workflows: string[] | null
  /** `builders`: only people who may build open it in the console. */
  readers: (typeof READERS)[number]
}
/** What a base has besides its documents and settings. */
export interface KnowledgeOwnership {
  /** The customer it belongs to. Null: it is the client's own. */
  customer?: string | null
  access?: Partial<KnowledgeAccess>
  details?: Record<string, string>
  /** Whether the routes for other products may reach it. */
  api?: boolean
}
export interface Reindexed {
  documents: number
  passages: number
  /** Passages that were not there before, or have other words now. Only these need a new line and a new vector. */
  changed: number
  /** Null: the base uses none. `left` above 0: call again, or the model could not be asked (see `warnings`). */
  context: { done: number; empty: number; left: number; tokens: number; costUsd: number } | null
  vectors: { done: number; left: number; tokens: number } | null
  warnings: string[]
}
/** One side of the test bench: what it sets other than the base does. The rest is as the base has it. */
export interface BenchSettings { chunk?: Partial<ChunkSettings>; search?: Partial<SearchSettings> }
export interface BenchSide {
  /** The complete settings this side ran with. */
  chunk: ChunkSettings
  search: SearchSettings
  /** Passages this way of cutting makes of the documents that are on. */
  passages: number
  /** Questions that a document answers, and questions that none answers. A score of no question is null. */
  answerable: number
  unanswerable: number
  /** Questions answered from the right document, or with nothing where nothing is right. */
  right: number
  /** Recall at `take`, over the answerable questions: the share of the right sources among the passages handed over. */
  recall: number | null
  /** Mean of 1 / place of the first right passage among the ones handed over, over the answerable questions. */
  mrr: number | null
  /** nDCG at `take`, over the answerable questions. */
  ndcg: number | null
  /** The share of all questions that got no passage at all. */
  nothing: number
  /** The same over the questions that no document answers, where nothing is the right answer. */
  silent: number | null
  /** Measured here, on this computer, from the question to the passages: the vector of the question, the search, the model that sorts. */
  ms: { average: number; slowest: number }
  /** Calls of the model that sorts, how many of them gave no usable answer, and what they took. */
  modelCalls: number
  modelFailed: number
  modelTokens: number
  costUsd: number
  /** Tokens the embedding model was sent for this side: the questions, and passages that had no vector. */
  embeddedTokens: number
  warnings: string[]
}
export interface BenchQuestion {
  id: number
  question: string
  answerable: boolean
  /** `rank`: the place of the first right passage among the ones handed over, 0 when none was, null when no document answers. */
  a: { rank: number | null; passages: number }
  b: { rank: number | null; passages: number }
  /** The side with the right passage nearer the top, or the one that gave nothing where nothing is right. */
  better: 'a' | 'b' | 'same'
}
export interface BenchRun {
  /** Its number when it was saved, else null. */
  id: number | null
  at: string
  by: string
  a: BenchSide
  b: BenchSide
  questions: BenchQuestion[]
  /** For how many questions each side did better. */
  better: { a: number; b: number; same: number }
}
export interface KnowledgeBase {
  name: string
  title: string
  customer: string | null
  access: KnowledgeAccess
  details: Record<string, string>
  api: boolean
  settings: KnowledgeSettings
  documents: number
  passages: number
  withoutVector: number
  /** Tokens sent to the embedding model so far. */
  embeddedTokens: number
  /** Passages that the chosen model has not written a line of context for. A document in one passage needs none. */
  withoutContext: number
  /** What the lines of context took so far. */
  contextTokens: number
  contextUsd: number
  updatedAt: string
}
export interface NewDocument {
  id?: string
  title?: string
  tags?: string[]
  filename?: string
  contentType?: string
  /** Without them a document that is replaced keeps the ones it has. */
  details?: Record<string, string>
  data: Uint8Array | string
}
/** The words of a document that answer a question, and not the number of a passage: that changes when the document is cut again. */
export interface KnowledgeQuote { document: string; text: string; /** 2 answers it, 1 helps. */ grade: 1 | 2 }
export interface KnowledgeQuestion { id: number; question: string; documents: string[]; quotes: KnowledgeQuote[] }
export interface WayScore {
  chunk: ChunkSettings
  methods: SearchMethod[]
  /** The model that sorted the passages again, when one was asked. */
  rerank: string | null
  /** Whether the lines of context were searched too. */
  context: boolean
  /** The way the knowledge base is set to now. */
  current: boolean
  passages: number
  /** Questions answered from the right document, or with nothing where nothing was right. */
  right: number
  /** How many questions a document answers, and how many none does. A score of no question is null. */
  answerable: number
  unanswerable: number
  /** Of the right sources of a question, the share that was handed over. */
  recall: number | null
  /** 1 when the passages with the most of the answer come first, less for each place they come later or when a source is missing. */
  ndcg: number | null
  /** Of the questions that no document answers, the share that got nothing. */
  silent: number | null
  /** Recall among the first `REACH` passages, before the list is cut: the most that sorting them again could give. */
  reach: number | null
  /** Mean of 1 / place of the first right passage, of the questions that have an answer. */
  mrr: number | null
  /** Per question: the place of the first right passage, 0 when none was. Where nothing is right: 1 for nothing found, else 0. */
  places: number[]
  /** The same among the first `REACH` passages, and 0 where nothing is right. */
  reachable: number[]
}
export interface Comparison {
  questions: KnowledgeQuestion[]
  ways: WayScore[]
  warnings: string[]
  /** What it took to ask a model to sort. `failed`: the questions it gave no usable answer for. */
  asked?: { model: string; calls: number; failed: number; tokens: number; costUsd: number }
}

const NAME = /^[a-z0-9][a-z0-9-]{0,59}$/
const MOST_CHARACTERS = 2_000_000
/** Search looks at every passage in memory. Above this a question takes too long. */
const MOST_PASSAGES = 20_000
const MOST_QUESTIONS = 200
const LONGEST_QUESTION = 4000
const AT_ONCE = 64
const MOST_QUOTES = 10
/** Questions a model is asked about at the same time. */
const TOGETHER = 4
/** Lines of context written in one request, so that it ends in time. */
const LINES = 12
/** How far down the list a right passage is looked for to say whether sorting again could help. */
export const REACH = 30
/** Earlier contents kept for one document. The oldest goes when there are more. */
export const MOST_VERSIONS = 20
/** Saved runs of the test bench kept for one base. */
export const MOST_BENCH_RUNS = 50
/** Rounds of lines and of vectors in one call of `reindex`, so that it ends in time. What is left is told. */
const MOST_ROUNDS = 40
const MOST_DETAILS = 30

const sha256Of = (text: string) => createHash('sha256').update(text).digest('hex')
/** The hash of a document kept before hashes were: the same as `sha256Of` gives for its text. */
const SHA = (t = '') => `coalesce(${t}sha256, encode(sha256(convert_to(${t}text, 'UTF8')), 'hex'))`
/** Short names and plain words only, so that a detail can be shown anywhere. */
function detailsOf(v: Record<string, string>): Record<string, string> {
  const out = Object.entries(v).map(([k, x]) => [k.trim().slice(0, 60), String(x).trim().slice(0, 2000)] as const).filter(([k, x]) => k && x)
  if (out.length > MOST_DETAILS) throw new BadRequestError(`At most ${MOST_DETAILS} details.`)
  return Object.fromEntries(out)
}
const accessOf = (v: unknown): KnowledgeAccess => {
  const a = (v ?? {}) as Partial<KnowledgeAccess>
  return { workflows: Array.isArray(a.workflows) ? [...new Set(a.workflows.map((w) => String(w).trim()).filter(Boolean))] : null, readers: a.readers === 'builders' ? 'builders' : 'everyone' }
}
const customerOf = (v: string | null | undefined) => v?.trim().slice(0, 120) || null
const statusOf = (d: Pick<KnowledgeDocument, 'enabled' | 'passages' | 'withoutContext' | 'withoutVector'>): DocumentStatus =>
  !d.enabled ? 'off' : !d.passages ? 'empty' : d.withoutContext ? 'needs-context' : d.withoutVector ? 'needs-vectors' : 'ready'

const slug = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '')
const modelOf = (c: EmbeddingChoice | null) => (c ? `${c.provider}/${c.model}` : null)
const iso = (d: unknown) => new Date(d as string).toISOString()
const headOf = (title: string, heading: string) => [title, heading].filter(Boolean).join(' > ')
/** A passage whose document has others, and is searched. Only such a one gets a line of context. */
const PLACED = `exists (select 1 from knowledge_documents d where d.tenant_id = c.tenant_id and d.base = c.base and d.id = c.document_id and d.enabled)
  and exists (select 1 from knowledge_chunks o where o.tenant_id = c.tenant_id and o.base = c.base and o.document_id = c.document_id and o.n <> c.n)`
/** What is searched and embedded: a passage out of its place says too little without its title and headings. */
const asFound = (title: string, c: Pick<Chunk, 'heading' | 'lead' | 'text'> & { context?: string | null }) => [headOf(title, c.heading), c.context, c.lead, c.text].filter(Boolean).join('\n')

/** What writing lines of context did and cost. */
interface Written { done: number; empty: number; tokens: number; costUsd: number }
/** One side of the test bench before it is run. */
interface BenchPlan { label: string; chunk: ChunkSettings; search: SearchSettings; meaning: boolean; sameCut: boolean; rows: PassageRow[]; warnings: string[] }
/** What the two sides of a run share: the tokens sent to the embedding model so far, and the measured everyday sentences. */
interface BenchSpent { tokens: number; strangers: number[][] | undefined }
interface Held { revision: number; index: PassageIndex; rows: PassageRow[] }
interface DocumentRow { key: string | null; title: string; filename: string | null; text: string; pages: unknown; headings: unknown; warnings: unknown; version: number; content_by: string | null; content_at: string; sha256: string }
/**
 * Who added the content a document has, and when: not changed by a new tag or by the same content sent again. A document
 * kept before these columns has its `added_by` and `updated_at` in them, and every statement that changes one of those
 * two copies them over first.
 */
const CONTENT_BY = (d = '') => `coalesce(${d}content_by, ${d}added_by)`
const CONTENT_AT = (d = '') => `coalesce(${d}content_at, ${d}updated_at)`
interface PassageRow { document_id: string; n: number; heading: string; lead: string; text: string; page: number; title: string; tags: string[]; of: number; embedding: number[] | null; context: string | null; /** The detail `url` of its document, as it was written. */ url?: string | null }

/** The documents a workspace answers from: kept, cut into passages, and searched. */
export class KnowledgeStore {
  private held = new Map<string, Held>()
  /** The last `reindex` of each collection that has not ended. */
  private reindexing = new Map<string, Promise<unknown>>()
  constructor(private o: { root: DatabaseRoot; documents: Documents; reader: DocumentReader; embedder?: Embedder; /** For calls that belong to no run. */ model?: (tenantId: string) => Model }) {}

  private db(tenantId: string) {
    return this.o.root.forTenant(tenantId)
  }
  private async base(db: Database, name: string): Promise<{ name: string; title: string; settings: KnowledgeSettings; revision: number; embedded_tokens: number; updated_at: string; customer: string | null; access: KnowledgeAccess; details: Record<string, string>; api: boolean }> {
    const [b] = await db.query('select * from knowledge_bases where name = $1', [name])
    if (!b) throw new NotFoundError(`There is no knowledge base called "${name}". Make it under Knowledge.`)
    const s = b.settings as Partial<KnowledgeSettings>
    return { ...b, access: accessOf(b.access), details: b.details ?? {}, settings: { chunk: { ...DEFAULT_SETTINGS.chunk, ...s.chunk }, search: { ...DEFAULT_SETTINGS.search, ...s.search }, embedding: s.embedding ?? null, context: s.context ?? null } } as never
  }
  private async changed(db: Database, base: string, by: string, action: string, detail: unknown = {}) {
    await db.query('update knowledge_bases set revision = revision + 1, updated_at = now() where name = $1', [base])
    await db.query('insert into audit_log (tenant_id, actor, action, target, detail) values (current_setting($1), $2, $3, $4, $5::jsonb)', ['app.tenant_id', by, action, base, JSON.stringify(detail)])
  }

  async list(tenantId: string, only?: string): Promise<KnowledgeBase[]> {
    const db = this.db(tenantId)
    const rows = await db.query(
      `select b.name, b.settings, b.title, b.customer, b.access, b.details, b.api, b.embedded_tokens, b.context_tokens, b.context_usd, b.updated_at,
         (select count(*) from knowledge_documents d where d.base = b.name)::int as documents,
         (select count(*) from knowledge_chunks c where c.base = b.name)::int as passages,
         (select count(*) from knowledge_chunks c where c.base = b.name and b.settings->'embedding'->>'model' is not null
            and c.embedding_model is distinct from (b.settings->'embedding'->>'provider') || '/' || (b.settings->'embedding'->>'model'))::int as without_vector,
         (select count(*) from knowledge_chunks c where c.base = b.name and b.settings->>'context' is not null and c.context_model is distinct from b.settings->>'context' and ${PLACED})::int as without_context
       from knowledge_bases b where $1::text is null or b.name = $1 order by b.title, b.name`, [only ?? null])
    return Promise.all(rows.map(async (r) => ({ name: r.name, title: r.title, customer: r.customer ?? null, access: accessOf(r.access), details: r.details ?? {}, api: r.api === true, settings: (await this.base(db, r.name)).settings, documents: r.documents, passages: r.passages, withoutVector: r.without_vector, embeddedTokens: Number(r.embedded_tokens), withoutContext: r.without_context, contextTokens: Number(r.context_tokens), contextUsd: Number(r.context_usd), updatedAt: iso(r.updated_at) })))
  }
  async get(tenantId: string, name: string): Promise<KnowledgeBase> {
    const [b] = await this.list(tenantId, name)
    if (!b) throw new NotFoundError(`There is no knowledge base called "${name}".`)
    return b
  }
  /** Whose a base is and who may reach it, without counting its documents. For a route that has to decide before it answers. */
  async ownership(tenantId: string, name: string): Promise<Pick<KnowledgeBase, 'name' | 'title' | 'customer' | 'access' | 'details' | 'api'>> {
    const b = await this.base(this.db(tenantId), name)
    return { name: b.name, title: b.title, customer: b.customer ?? null, access: b.access, details: b.details, api: b.api === true }
  }

  async create(tenantId: string, a: { title: string; name?: string } & KnowledgeOwnership, by: string): Promise<KnowledgeBase> {
    const title = a.title.trim()
    const name = a.name ?? slug(title)
    if (!title) throw new BadRequestError('Give the knowledge base a name.')
    if (!NAME.test(name)) throw new BadRequestError('The short name may have small letters, digits and dashes.')
    const db = this.db(tenantId)
    const made = await db.query(
      'insert into knowledge_bases (tenant_id, name, title, settings, customer, access, details, api) values ($1,$2,$3,$4::jsonb,$5,$6::jsonb,$7::jsonb,$8) on conflict do nothing returning name',
      [tenantId, name, title, JSON.stringify(DEFAULT_SETTINGS), customerOf(a.customer), a.access ? JSON.stringify(accessOf(a.access)) : null, JSON.stringify(detailsOf(a.details ?? {})), a.api === true])
    if (!made.length) throw new ConflictError(`There is already a knowledge base called "${name}".`)
    await this.changed(db, name, by, 'knowledge.create')
    return this.get(tenantId, name)
  }

  /**
   * Makes a base with its first documents, once: whose it is and who may reach it, then how it cuts and searches,
   * then the documents (each is cut once, the way the settings say), then the questions with a known answer. One that
   * is there stays as it is, whatever a person did to it. One that could not be made whole is taken away again, so
   * that the next try starts from nothing and the mistake is told every time.
   */
  async ensure(tenantId: string, a: { name: string; title: string; documents: NewDocument[]; settings?: { chunk?: Partial<ChunkSettings>; search?: Partial<SearchSettings> }; questions?: { question: string; documents: string[] }[] } & KnowledgeOwnership, by = 'seed'): Promise<boolean> {
    const [there] = await this.db(tenantId).query('select 1 from knowledge_bases where name = $1', [a.name])
    if (there) return false
    await this.create(tenantId, { name: a.name, title: a.title, customer: a.customer, access: a.access, details: a.details, api: a.api }, by)
    try {
      if (a.settings) await this.configure(tenantId, a.name, { settings: a.settings }, by)
      for (const d of a.documents) await this.add(tenantId, a.name, d, by)
      for (const q of a.questions ?? []) await this.addQuestion(tenantId, a.name, q)
    } catch (e) {
      await this.remove(tenantId, a.name, by).catch(() => undefined)
      throw e
    }
    return true
  }

  async remove(tenantId: string, name: string, by: string): Promise<void> {
    const db = this.db(tenantId)
    await this.base(db, name)
    const files = await db.query<{ key: string }>('select key from knowledge_documents where base = $1 and key is not null', [name])
    await db.transaction(async (tx) => {
      await this.changed(tx, name, by, 'knowledge.delete')
      for (const t of ['knowledge_chunks', 'knowledge_documents', 'knowledge_document_versions', 'knowledge_questions', 'knowledge_bench_runs']) await tx.query(`delete from ${t} where base = $1`, [name])
      await tx.query('delete from knowledge_bases where name = $1', [name])
    })
    this.held.delete(`${tenantId}/${name}`)
    for (const f of files) await this.o.documents.delete(f.key)
  }

  /**
   * New settings. A new way of cutting cuts every document again; a new embedding model needs `embed` afterwards.
   * Whose the base is, who may search and open it, its details and whether other products reach it: each stays as it is when it is not given.
   */
  async configure(tenantId: string, name: string, a: { title?: string; settings?: { chunk?: Partial<ChunkSettings>; search?: Partial<SearchSettings>; embedding?: EmbeddingChoice | null; context?: string | null } } & KnowledgeOwnership, by: string): Promise<KnowledgeBase> {
    const db = this.db(tenantId)
    const b = await this.base(db, name)
    const s: KnowledgeSettings = { chunk: { ...b.settings.chunk, ...a.settings?.chunk }, search: { ...b.settings.search, ...a.settings?.search }, embedding: a.settings?.embedding === undefined ? b.settings.embedding : a.settings.embedding, context: a.settings?.context === undefined ? b.settings.context : a.settings.context }
    if (s.chunk.overlap > s.chunk.size / 2) throw new BadRequestError('Passages may repeat at most half of their size.')
    if (!s.embedding) s.search.methods = s.search.methods.filter((m) => m !== 'meaning')
    if (!s.search.methods.length) throw new BadRequestError('Choose at least one way to search.')
    // null is how a lowest match is taken away again. It is not kept, so that the settings look as they did before there was one
    if (s.search.least === null) delete s.search.least
    const access = a.access ? accessOf({ ...b.access, ...Object.fromEntries(Object.entries(a.access).filter(([, v]) => v !== undefined)) }) : b.access
    const customer = a.customer === undefined ? b.customer : customerOf(a.customer)
    await db.transaction(async (tx) => {
      await tx.query('update knowledge_bases set title = $2, settings = $3::jsonb, customer = $4, access = $5::jsonb, details = $6::jsonb, api = $7 where name = $1',
        [name, a.title?.trim() || b.title, JSON.stringify(s), customer, JSON.stringify(access), JSON.stringify(a.details ? detailsOf(a.details) : b.details), a.api ?? b.api])
      if (JSON.stringify(s.chunk) !== JSON.stringify(b.settings.chunk)) for (const d of await this.sources(tx, name)) await this.cut(tx, tenantId, name, d.id, d.source, s.chunk)
      // the line is part of what was embedded. It is kept, so that switching back costs nothing
      if (s.context !== b.settings.context) await tx.query(`update knowledge_chunks set embedding = null, embedding_model = null where base = $1 and context <> ''`, [name])
      await this.changed(tx, name, by, 'knowledge.settings', s)
      // who may read it is its own line in the audit log, so that it is found without reading every change of settings
      if (a.customer !== undefined || a.access || a.api !== undefined) await this.changed(tx, name, by, 'knowledge.access', { customer, access, api: a.api ?? b.api })
    })
    return this.get(tenantId, name)
  }

  private async sources(db: Database, base: string): Promise<{ id: string; title: string; tags: string[]; enabled: boolean; source: SourceText }[]> {
    const rows = await db.query('select id, title, tags, enabled, text, pages, headings from knowledge_documents where base = $1 order by id', [base])
    return rows.map((r) => ({ id: r.id, title: r.title, tags: r.tags, enabled: r.enabled, source: { text: r.text, pages: r.pages, headings: r.headings } }))
  }

  /**
   * Cuts a document and keeps its passages. `keep`: the text of the document is the one that was cut before, so a passage
   * that comes out the same keeps its line of context, and with `vectors` (the title is the same too) its vector. Both
   * were paid for. Without `keep` every passage starts with neither, as the text may say something else now.
   */
  private async cut(tx: Database, tenantId: string, base: string, id: string, source: SourceText, o: ChunkSettings, keep?: { vectors: boolean }): Promise<{ passages: number; kept: number }> {
    const chunks = chunkText(source, o)
    const same = (c: { start_at: number; end_at: number; heading: string; lead: string; text: string }) => JSON.stringify([c.start_at, c.end_at, c.heading, c.lead, c.text])
    const had = new Map((keep ? await tx.query('select start_at, end_at, heading, lead, text, embedding, embedding_model, context, context_model from knowledge_chunks where base = $1 and document_id = $2', [base, id]) : []).map((r) => [same(r as never), r]))
    await tx.query('delete from knowledge_chunks where base = $1 and document_id = $2', [base, id])
    const [n] = await tx.query('select count(*)::int as n from knowledge_chunks where base = $1', [base])
    if (n!.n + chunks.length > MOST_PASSAGES) throw new BadRequestError(`A knowledge base holds at most ${MOST_PASSAGES.toLocaleString('en-US')} passages. Use longer passages, or a second knowledge base.`)
    let kept = 0
    // fewer at a time with vectors in them, which are long
    const step = had.size ? 100 : 500
    for (let i = 0; i < chunks.length; i += step) {
      const rows = chunks.slice(i, i + step).map((c, j) => {
        const row = { n: i + j + 1, start_at: c.start, end_at: c.end, page: c.page, heading: c.heading, lead: c.lead, text: c.text }
        const old = had.get(same(row))
        if (old) kept++
        return { ...row, context: old?.context ?? null, context_model: old?.context_model ?? null, v: (keep?.vectors && old?.embedding) || null, embedding_model: (keep?.vectors && old?.embedding_model) || null }
      })
      await tx.query(
        `insert into knowledge_chunks (tenant_id, base, document_id, n, start_at, end_at, page, heading, lead, text, context, context_model, embedding, embedding_model)
         select $1, $2, $3, n, start_at, end_at, page, heading, lead, text, context, context_model,
           case when jsonb_typeof(v) = 'array' then array(select e::real from jsonb_array_elements_text(v) with ordinality t(e, o) order by o) end, embedding_model
         from jsonb_to_recordset($4::jsonb) as x(n int, start_at int, end_at int, page int, heading text, lead text, text text, context text, context_model text, v jsonb, embedding_model text)`,
        [tenantId, base, id, JSON.stringify(rows)])
    }
    return { passages: chunks.length, kept }
  }

  async documents(tenantId: string, base: string): Promise<KnowledgeDocument[]> {
    const db = this.db(tenantId)
    const b = await this.base(db, base)
    const rows = await db.query(
      `select d.id, d.title, d.filename, d.tags, d.enabled, d.warnings, d.added_by, d.updated_at, d.version, d.details, ${SHA('d.')} as sha256, length(d.text)::int as characters, count(c.n)::int as passages,
         count(c.n) filter (where $2::text is not null and c.embedding_model is distinct from $2)::int as without_vector,
         count(c.n) filter (where $3::text is not null and c.context_model is distinct from $3)::int as without_context
       from knowledge_documents d left join knowledge_chunks c on c.tenant_id = d.tenant_id and c.base = d.base and c.document_id = d.id
       where d.base = $1 group by d.tenant_id, d.base, d.id order by d.title, d.id`, [base, modelOf(b.settings.embedding), b.settings.context])
    return rows.map((r) => {
      // as `describe` sees it: a document in one passage needs no line, and one that is off gets none
      const d = { enabled: r.enabled as boolean, passages: r.passages as number, withoutVector: r.without_vector as number, withoutContext: r.enabled && r.passages > 1 ? (r.without_context as number) : 0 }
      return { id: r.id, title: r.title, filename: r.filename, tags: r.tags, enabled: d.enabled, characters: r.characters, passages: d.passages, withoutVector: d.withoutVector, warnings: r.warnings, addedBy: r.added_by, updatedAt: iso(r.updated_at), withoutContext: d.withoutContext, version: r.version, details: r.details ?? {}, sha256: r.sha256, status: statusOf(d) }
    })
  }

  /** One document with its passages, or with the passages other settings would give. `context` is what a model wrote, not the document. */
  async document(tenantId: string, base: string, id: string, tryChunk?: ChunkSettings): Promise<KnowledgeDocument & { text: string; chunks: (Chunk & { context?: string })[] }> {
    const db = this.db(tenantId)
    const b = await this.base(db, base)
    const d = (await this.documents(tenantId, base)).find((x) => x.id === id)
    if (!d) throw new NotFoundError(`There is no document "${id}" in this knowledge base.`)
    const [r] = await db.query('select text, pages, headings from knowledge_documents where base = $1 and id = $2', [base, id])
    const lines = tryChunk || !b.settings.context ? [] : await db.query<{ n: number; context: string }>(`select n, context from knowledge_chunks where base = $1 and document_id = $2 and context_model = $3 and context <> ''`, [base, id, b.settings.context])
    const context = new Map(lines.map((x) => [x.n, x.context]))
    return { ...d, text: r!.text, chunks: chunkText(r as never, tryChunk ?? b.settings.chunk).map((c, i) => (context.has(i + 1) ? { ...c, context: context.get(i + 1)! } : c)) }
  }

  /** Reads, cuts and keeps a document. The same id again replaces it. */
  async add(tenantId: string, base: string, a: NewDocument, by: string): Promise<KnowledgeDocument> {
    const db = this.db(tenantId)
    const b = await this.base(db, base)
    const filename = a.filename?.split(/[\\/]/).pop()?.trim() || undefined
    const data = typeof a.data === 'string' ? new TextEncoder().encode(a.data) : a.data
    let read
    try {
      read = await readForKnowledge(this.o.reader, { data, filename: filename ?? 'text.md', contentType: a.contentType ?? (filename ? '' : 'text/markdown') })
    } catch (e) {
      throw new BadRequestError(`${filename ?? 'The text'} could not be read: ${(e as Error).message}`)
    }
    // a zero byte is not allowed in a Postgres text
    const source: SourceText = { text: read.text.replaceAll('\0', ' '), pages: read.pages, headings: read.headings ?? [] }
    if (!source.text.trim()) throw new BadRequestError(`${filename ?? 'The text'} has no text in it. A scan has to be made into text first.`)
    if (source.text.length > MOST_CHARACTERS) throw new BadRequestError(`${filename ?? 'The text'} is too long: at most ${MOST_CHARACTERS.toLocaleString('en-US')} characters. Split it into parts.`)
    const first = /^#\s+(.+)$/m.exec(source.text.slice(0, 2000))?.[1]
    const title = (a.title?.trim() || read.title || first || filename?.replace(/\.\w+$/, '').replace(/[_-]+/g, ' ') || 'Untitled').slice(0, 200)
    const tags = [...new Set((a.tags ?? read.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 20)
    // the id is what a reply cites, so a file that is sent again keeps it
    const id = (a.id ?? (slug(filename?.replace(/\.\w+$/, '') ?? title) || createHash('sha256').update(data).digest('hex').slice(0, 12))).slice(0, 80)
    // the id is part of the place where the file is kept: one made of dots alone would point beside that place
    if (!/^(?!\.+$)[\w.-]+$/.test(id)) throw new BadRequestError('The id of a document may have letters, digits, dots, dashes and underscores, and not dots alone.')
    const key = filename ? `${tenantId}/knowledge/${base}/${id}/${filename.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '_')}` : null
    const sha = sha256Of(source.text)
    const details = a.details ? JSON.stringify(detailsOf(a.details)) : null
    if (key) await this.o.documents.put(key, data, { contentType: a.contentType })
    const old = await db.transaction(async (tx) => {
      // read and replaced in one go, so that two uploads of one id cannot both keep the same earlier content
      const old = await this.rowOf(tx, base, id)
      const same = old?.sha256 === sha
      if (old && !same) await this.keepVersion(tx, tenantId, base, id, old)
      await tx.query(
        `insert into knowledge_documents (tenant_id, base, id, title, filename, content_type, key, tags, text, pages, headings, warnings, added_by, sha256, version, details, content_by, content_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::jsonb,$11::jsonb,$12::jsonb,$13,$14,$15,coalesce($16::jsonb, '{}'),$13,now())
         on conflict (tenant_id, base, id) do update set title = excluded.title, filename = excluded.filename, content_type = excluded.content_type, key = excluded.key, tags = excluded.tags,
           text = excluded.text, pages = excluded.pages, headings = excluded.headings, warnings = excluded.warnings, updated_at = now(),
           added_by = case when $17 then knowledge_documents.added_by else excluded.added_by end,
           content_by = case when $17 then ${CONTENT_BY('knowledge_documents.')} else excluded.content_by end,
           content_at = case when $17 then ${CONTENT_AT('knowledge_documents.')} else excluded.content_at end,
           sha256 = excluded.sha256, version = excluded.version, details = coalesce($16::jsonb, knowledge_documents.details)`,
        [tenantId, base, id, title, filename ?? null, a.contentType ?? null, key, JSON.stringify(tags), source.text, JSON.stringify(source.pages), JSON.stringify(source.headings), JSON.stringify(read.warnings), by, sha, old ? old.version + (same ? 0 : 1) : 1, details, same])
      // the same content again: what was made for its passages is still right, and the vectors too while the title is
      await this.cut(tx, tenantId, base, id, source, b.settings.chunk, same ? { vectors: old!.title === title } : undefined)
      await this.changed(tx, base, by, old ? 'knowledge.replace' : 'knowledge.add', { document: id })
      return old
    })
    if (old?.key && old.key !== key) await this.o.documents.delete(old.key)
    return (await this.documents(tenantId, base)).find((d) => d.id === id)!
  }

  /** The row of a document as it is now. Nobody else changes it until the transaction ends. */
  private async rowOf(tx: Database, base: string, id: string): Promise<DocumentRow | undefined> {
    const [d] = await tx.query<DocumentRow>(
      `select key, title, filename, text, pages, headings, warnings, version, ${CONTENT_BY()} as content_by, ${CONTENT_AT()} as content_at, ${SHA()} as sha256 from knowledge_documents where base = $1 and id = $2 for update`, [base, id])
    return d
  }

  /** Puts the content a document has into its earlier versions, and drops the oldest when there are too many. */
  private async keepVersion(tx: Database, tenantId: string, base: string, id: string, d: DocumentRow) {
    await tx.query(
      `insert into knowledge_document_versions (tenant_id, base, document_id, version, title, filename, text, pages, headings, warnings, sha256, added_by, added_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11,$12,$13) on conflict do nothing`,
      [tenantId, base, id, d.version, d.title, d.filename, d.text, JSON.stringify(d.pages), JSON.stringify(d.headings), JSON.stringify(d.warnings), d.sha256, d.content_by, d.content_at])
    await tx.query(
      `delete from knowledge_document_versions where base = $1 and document_id = $2
         and version not in (select version from knowledge_document_versions where base = $1 and document_id = $2 order by version desc limit ${MOST_VERSIONS})`, [base, id])
  }

  /** The contents a document has and had, the newest first. The first is the one that is searched. */
  async versions(tenantId: string, base: string, id: string): Promise<DocumentVersion[]> {
    const db = this.db(tenantId)
    await this.base(db, base)
    const rows = await db.query(
      `select version, true as current, title, filename, length(text)::int as characters, ${SHA()} as sha256, ${CONTENT_BY()} as added_by, ${CONTENT_AT()} as added_at from knowledge_documents where base = $1 and id = $2
       union all
       select version, false, title, filename, length(text)::int, sha256, added_by, added_at from knowledge_document_versions where base = $1 and document_id = $2
       order by version desc`, [base, id])
    if (!rows.length) throw new NotFoundError(`There is no document "${id}" in this knowledge base.`)
    return rows.map((r) => ({ version: r.version, current: r.current, title: r.title, filename: r.filename, characters: r.characters, sha256: r.sha256, addedBy: r.added_by, addedAt: iso(r.added_at) }))
  }

  /** One content of a document, with its text. */
  async version(tenantId: string, base: string, id: string, n: number): Promise<DocumentVersion & { text: string }> {
    const v = (await this.versions(tenantId, base, id)).find((x) => x.version === n)
    if (!v) throw new NotFoundError(`There is no version ${n} of "${id}". The last ${MOST_VERSIONS} earlier ones are kept.`)
    const [r] = await this.db(tenantId).query<{ text: string }>(
      v.current ? 'select text from knowledge_documents where base = $1 and id = $2' : 'select text from knowledge_document_versions where base = $1 and document_id = $2 and version = $3', v.current ? [base, id] : [base, id, n])
    return { ...v, text: r!.text }
  }

  /**
   * Makes an earlier content the one that is searched again. It becomes a new version, and the content it takes the
   * place of is kept. The file that was sent for the earlier version is not kept, only its text, so no file is left.
   */
  async restore(tenantId: string, base: string, id: string, n: number, by: string): Promise<KnowledgeDocument> {
    const db = this.db(tenantId)
    const b = await this.base(db, base)
    const file = await db.transaction(async (tx) => {
      const now = await this.rowOf(tx, base, id)
      if (!now) throw new NotFoundError(`There is no document "${id}" in this knowledge base.`)
      if (n === now.version) throw new BadRequestError(`Version ${n} is the one in use.`)
      const [v] = await tx.query('select title, filename, text, pages, headings, warnings, sha256 from knowledge_document_versions where base = $1 and document_id = $2 and version = $3', [base, id, n])
      if (!v) throw new NotFoundError(`There is no version ${n} of "${id}". The last ${MOST_VERSIONS} earlier ones are kept.`)
      // the same words as now: there is nothing to bring back, and no version to make
      if (v.sha256 === now.sha256) return undefined
      await this.keepVersion(tx, tenantId, base, id, now)
      await tx.query(
        `update knowledge_documents set title = $3, filename = $4, content_type = null, key = null, text = $5, pages = $6::jsonb, headings = $7::jsonb, warnings = $8::jsonb, sha256 = $9,
           version = $10, added_by = $11, content_by = $11, content_at = now(), updated_at = now() where base = $1 and id = $2`,
        [base, id, v.title, v.filename, v.text, JSON.stringify(v.pages), JSON.stringify(v.headings), JSON.stringify(v.warnings), v.sha256, now.version + 1, by])
      await this.cut(tx, tenantId, base, id, { text: v.text, pages: v.pages, headings: v.headings }, b.settings.chunk)
      await this.changed(tx, base, by, 'knowledge.restore', { document: id, from: n, version: now.version + 1 })
      return now.key
    })
    if (file) await this.o.documents.delete(file)
    return (await this.documents(tenantId, base)).find((d) => d.id === id)!
  }

  /**
   * Cuts again from the text that is kept, one document or all of them. A passage that comes out as it was keeps its line
   * of context and its vector. Then, where the base uses them, the lines and the vectors that are missing are made, the
   * lines first because a line is part of what is embedded. That can cost money. A model that cannot be asked does not
   * undo the cut: `warnings` says so and `left` says what still waits. A passage that waits for its line gets no vector
   * yet, because the line would empty it again. Calls for one collection run one after another in this process, or two at
   * once would pay for the same lines.
   */
  async reindex(tenantId: string, base: string, o: { document?: string; signal?: AbortSignal } = {}, by = 'system'): Promise<Reindexed> {
    const key = `${tenantId}/${base}`
    const mine = (this.reindexing.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => {
      o.signal?.throwIfAborted()
      return this.reindexNow(tenantId, base, o, by)
    })
    this.reindexing.set(key, mine)
    try {
      return await mine
    } finally {
      if (this.reindexing.get(key) === mine) this.reindexing.delete(key)
    }
  }

  private async reindexNow(tenantId: string, base: string, o: { document?: string; signal?: AbortSignal }, by: string): Promise<Reindexed> {
    const db = this.db(tenantId)
    const b = await this.base(db, base)
    const out: Reindexed = { documents: 0, passages: 0, changed: 0, context: null, vectors: null, warnings: [] }
    await db.transaction(async (tx) => {
      const sources = (await this.sources(tx, base)).filter((d) => !o.document || d.id === o.document)
      if (o.document && !sources.length) throw new NotFoundError(`There is no document "${o.document}" in this knowledge base.`)
      for (const d of sources) {
        const r = await this.cut(tx, tenantId, base, d.id, d.source, b.settings.chunk, { vectors: true })
        out.documents++
        out.passages += r.passages
        out.changed += r.passages - r.kept
      }
      await this.changed(tx, base, by, 'knowledge.reindex', { ...(o.document ? { document: o.document } : {}), passages: out.passages, changed: out.changed })
    })
    const told = (what: string, e: unknown) => { o.signal?.throwIfAborted(); out.warnings.push(`${what}: ${(e as Error).message}`) }
    if (b.settings.context) {
      const sum = { done: 0, empty: 0, left: 0, tokens: 0, costUsd: 0 }
      try {
        for (let round = 0; round < MOST_ROUNDS; round++) {
          const before = sum.done
          const r = await this.describe(tenantId, base, { signal: o.signal, document: o.document, sum })
          sum.left = r.left
          if (!r.left || sum.done === before) break
        }
      } catch (e) {
        told('The lines of context were not all written', e)
        sum.left = (await this.documents(tenantId, base)).filter((d) => !o.document || d.id === o.document).reduce((n, d) => n + d.withoutContext, 0)
      }
      out.context = sum
    }
    if (b.settings.embedding) {
      const sum = { done: 0, left: 0, tokens: 0 }
      try {
        for (let round = 0; round < MOST_ROUNDS; round++) {
          const before = sum.done
          const r = await this.embed(tenantId, base, o.signal, o.document, { tally: sum, notWaiting: true })
          sum.left = r.left
          if (!r.left || sum.done === before) break
        }
      } catch (e) {
        told('The vectors were not all made', e)
        sum.left = (await this.documents(tenantId, base)).filter((d) => !o.document || d.id === o.document).reduce((n, d) => n + d.withoutVector, 0)
      }
      out.vectors = sum
    }
    return out
  }

  async change(tenantId: string, base: string, id: string, a: { title?: string; tags?: string[]; enabled?: boolean; details?: Record<string, string> }, by: string): Promise<void> {
    const db = this.db(tenantId)
    const done = await db.query(
      `update knowledge_documents set title = coalesce($3, title), tags = coalesce($4::jsonb, tags), enabled = coalesce($5, enabled), details = coalesce($6::jsonb, details), content_by = ${CONTENT_BY()}, content_at = ${CONTENT_AT()}, updated_at = now() where base = $1 and id = $2 returning id`,
      [base, id, a.title?.trim() || null, a.tags ? JSON.stringify([...new Set(a.tags.map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 20)) : null, a.enabled ?? null, a.details ? JSON.stringify(detailsOf(a.details)) : null])
    if (!done.length) throw new NotFoundError(`There is no document "${id}" in this knowledge base.`)
    // the title is part of what was embedded
    if (a.title?.trim()) await db.query('update knowledge_chunks set embedding = null, embedding_model = null where base = $1 and document_id = $2', [base, id])
    await this.changed(db, base, by, 'knowledge.change', { document: id, ...a })
  }

  async drop(tenantId: string, base: string, id: string, by: string): Promise<void> {
    const db = this.db(tenantId)
    const gone = await db.transaction(async (tx) => {
      await tx.query('delete from knowledge_chunks where base = $1 and document_id = $2', [base, id])
      await tx.query('delete from knowledge_document_versions where base = $1 and document_id = $2', [base, id])
      const r = await tx.query<{ key: string | null }>('delete from knowledge_documents where base = $1 and id = $2 returning key', [base, id])
      if (r.length) await this.changed(tx, base, by, 'knowledge.remove', { document: id })
      return r[0]
    })
    if (!gone) throw new NotFoundError(`There is no document "${id}" in this knowledge base.`)
    if (gone.key) await this.o.documents.delete(gone.key)
  }

  /** Makes vectors for passages that have none of the chosen model, some at a time. Call again while `left` is above 0. `only`: the passages of that document. */
  async embed(tenantId: string, base: string, signal?: AbortSignal, only?: string, { tally, notWaiting }: { /** Counted up as the work is done, so that it also holds what was done when a later part fails. */ tally?: { done: number; tokens: number }; /** Leaves out passages that still wait for their line of context. They stay counted in `left`. */ notWaiting?: boolean } = {}): Promise<{ done: number; left: number; tokens: number }> {
    const db = this.db(tenantId)
    const { settings } = await this.base(db, base)
    const choice = settings.embedding
    if (!choice || !this.o.embedder) throw new BadRequestError('Choose an embedding model first.')
    const model = modelOf(choice)
    const good = (v: number[][], n: number) => v.length === n && v.every((x) => x?.length && x.length === v[0]!.length && x.every(Number.isFinite))
    let extra = 0
    const [known] = await db.query(`select strangers->>'model' as model from knowledge_bases where name = $1`, [base])
    if (known?.model !== model) {
      const r = await this.o.embedder.embed(choice, STRANGERS, signal)
      if (!good(r.vectors, STRANGERS.length)) throw new Error('The embedding model did not answer with one vector for each text.')
      extra = r.tokens
      if (tally) tally.tokens += extra
      await db.query('update knowledge_bases set revision = revision + 1, embedded_tokens = embedded_tokens + $2, strangers = $3::jsonb where name = $1', [base, extra, JSON.stringify({ model, vectors: r.vectors.map((v) => unit(v).map((x) => Math.round(x * 1e5) / 1e5)) })])
    }
    const rows = await db.query(
      `select c.document_id, c.n, c.heading, c.lead, c.text, c.context, c.context_model, d.title from knowledge_chunks c join knowledge_documents d on d.tenant_id = c.tenant_id and d.base = c.base and d.id = c.document_id
       where c.base = $1 and c.embedding_model is distinct from $2 and ($4::text is null or c.document_id = $4)
         and ($5::text is null or c.context_model is not distinct from $5 or not (${PLACED})) order by c.document_id, c.n limit $3`, [base, model, AT_ONCE, only ?? null, (notWaiting && settings.context) || null])
    const remaining = async () => (await db.query<{ n: number }>('select count(*)::int as n from knowledge_chunks where base = $1 and embedding_model is distinct from $2 and ($3::text is null or document_id = $3)', [base, model, only ?? null]))[0]!.n
    if (!rows.length) return { done: 0, left: await remaining(), tokens: extra }
    const { vectors, tokens } = await this.o.embedder.embed(choice, rows.map((r) => asFound(r.title, { ...(r as Chunk), context: settings.context && r.context_model === settings.context ? r.context : null })), signal)
    if (!good(vectors, rows.length)) throw new Error('The embedding model did not answer with one vector for each passage.')
    await db.transaction(async (tx) => {
      // a passage that was cut again or got another line in the meantime is not what was embedded, and stays without a vector
      await tx.query(
        `update knowledge_chunks c set embedding = array(select e::real from jsonb_array_elements_text(x.v) with ordinality t(e, o) order by o), embedding_model = $2
         from jsonb_to_recordset($3::jsonb) as x(d text, n int, t text, c text, m text, v jsonb) where c.base = $1 and c.document_id = x.d and c.n = x.n and c.text = x.t
           and c.context is not distinct from x.c and c.context_model is not distinct from x.m and exists (select 1 from knowledge_bases b where b.tenant_id = c.tenant_id and b.name = $1 and b.settings->>'context' is not distinct from $4::text)`,
        [base, model, JSON.stringify(rows.map((r, i) => ({ d: r.document_id, n: r.n, t: r.text, c: r.context, m: r.context_model, v: unit(vectors[i]!) }))), settings.context])
      await tx.query('update knowledge_bases set revision = revision + 1, embedded_tokens = embedded_tokens + $2 where name = $1', [base, tokens])
    })
    if (tally) { tally.done += rows.length; tally.tokens += tokens }
    return { done: rows.length, left: await remaining(), tokens: tokens + extra }
  }

  /**
   * Has the chosen model write a line of context for passages that have none of it, some at a time. Call again while `left`
   * is above 0, and make vectors afterwards: the line is part of what is embedded. Each line is kept as soon as it is there,
   * so a stop or an error half way loses nothing that was paid for. `empty` ones got no usable line and are not asked again.
   * Nothing claims the passages: two requests at the same time both ask the model for the same ones, and both are paid.
   */
  async describe(tenantId: string, base: string, { signal, model = this.o.model?.(tenantId), document, sum = { done: 0, empty: 0, tokens: 0, costUsd: 0 } }: { signal?: AbortSignal; model?: Model; /** Only the passages of this document. */ document?: string; /** Counted up as the calls end, so that it also holds what was done when one fails. */ sum?: Written } = {}): Promise<Written & { left: number }> {
    const db = this.db(tenantId)
    const name = (await this.base(db, base)).settings.context
    if (!name || !model) throw new BadRequestError('Choose a model for the lines of context first.')
    const waiting = `c.base = $1 and c.context_model is distinct from $2 and ($3::text is null or c.document_id = $3) and ${PLACED}`
    const rows = await db.query<{ document_id: string; n: number; start_at: number; lead: string; text: string }>(
      `select c.document_id, c.n, c.start_at, c.lead, c.text from knowledge_chunks c where ${waiting} order by c.document_id, c.n limit $4`, [base, name, document ?? null, LINES])
    const documents = new Map((await db.query<{ id: string; title: string; text: string }>('select id, title, text from knowledge_documents where base = $1 and id = any($2::text[])', [base, [...new Set(rows.map((r) => r.document_id))]])).map((d) => [d.id, d]))
    const write = async (r: (typeof rows)[number]) => {
      const a = await placeInWords(model, name, documents.get(r.document_id)!, { start_at: r.start_at, text: [r.lead, r.text].filter(Boolean).join('\n') }, signal).catch(async (e) => {
        // a call that was paid and then failed still cost money. The error of the call goes on, whatever happens to this note
        const paid = paidOf(e)
        if (paid) {
          sum.tokens += paid.tokensIn + paid.tokensOut
          sum.costUsd += paid.costUsd
          await db.query('update knowledge_bases set context_tokens = context_tokens + $2, context_usd = context_usd + $3 where name = $1', [base, paid.tokensIn + paid.tokensOut, paid.costUsd]).catch(() => undefined)
        }
        throw e
      })
      await db.transaction(async (tx) => {
        // a passage that was cut again in the meantime has another text, and stays without a line
        const kept = await tx.query(
          `update knowledge_chunks set context = $4, context_model = $5, embedding = case when $4 = '' then embedding end, embedding_model = case when $4 = '' then embedding_model end
           where base = $1 and document_id = $2 and n = $3 and text = $6 returning n`, [base, r.document_id, r.n, a.context, name, r.text])
        await tx.query('update knowledge_bases set revision = revision + 1, context_tokens = context_tokens + $2, context_usd = context_usd + $3 where name = $1', [base, a.tokens, a.costUsd])
        if (kept.length) { sum.done++; if (!a.context) sum.empty++ }
      })
      sum.tokens += a.tokens
      sum.costUsd += a.costUsd
    }
    const stretches = new Map<string, typeof rows>()
    for (const r of rows) { const key = `${r.document_id} ${stretchOf(r.start_at)}`; stretches.set(key, [...(stretches.get(key) ?? []), r]) }
    for (const [first, ...others] of stretches.values()) {
      // alone, so that the provider has the document in its cache for the others
      await write(first!)
      for (let i = 0; i < others.length; i += TOGETHER) {
        const r = await Promise.allSettled(others.slice(i, i + TOGETHER).map(write))
        const failed = r.find((x) => x.status === 'rejected')
        if (failed) throw failed.reason
      }
    }
    const [left] = await db.query(`select count(*)::int as n from knowledge_chunks c where ${waiting}`, [base, name, document ?? null])
    return { ...sum, left: left!.n }
  }

  /** The passages in memory, read again only when the base changed. */
  private async index(tenantId: string, db: Database, base: string, { revision, settings }: { revision: number; settings: KnowledgeSettings }): Promise<Held> {
    const model = modelOf(settings.embedding)
    const key = `${tenantId}/${base}`
    const had = this.held.get(key)
    if (had?.revision === revision) {
      this.held.delete(key)
      this.held.set(key, had)
      return had
    }
    const rows = await db.query<PassageRow>(
      `select c.document_id, c.n, c.heading, c.lead, c.text, c.page, d.title, d.tags, count(*) over (partition by c.document_id)::int as of,
         case when c.embedding_model = $2 then c.embedding end as embedding, case when c.context_model = $3 then nullif(c.context, '') end as context,
         d.details->>'url' as url
       from knowledge_chunks c join knowledge_documents d on d.tenant_id = c.tenant_id and d.base = c.base and d.id = c.document_id
       where c.base = $1 and d.enabled order by c.document_id, c.n`, [base, model, settings.context])
    const [b] = model ? await db.query(`select strangers->'vectors' as vectors from knowledge_bases where name = $1 and strangers->>'model' = $2`, [base, model]) : []
    const now = { revision, rows, index: indexOf(rows, b?.vectors as number[][] | undefined) }
    this.held.set(key, now)
    if (this.held.size > 20) this.held.delete(this.held.keys().next().value!)
    return now
  }

  private async vectorOf(choice: EmbeddingChoice, question: string, signal?: AbortSignal): Promise<number[]> {
    if (!this.o.embedder) throw new Error('this platform has no embedding model')
    const { vectors } = await this.o.embedder.embed(choice, [question], signal)
    if (!vectors[0]?.length) throw new Error('the embedding model gave no vector')
    return unit(vectors[0])
  }

  /**
   * Has a model sort what a search found. An empty list: it said that none of them answers. With `pick`, what it did not
   * name is left out, also when it named none of them without saying so. A model that cannot be asked, or whose answer is
   * no list, leaves the order of the search.
   */
  private async sorted(held: Pick<Held, 'rows'>, list: Ranked[], model: Model | undefined, name: string, question: string, signal?: AbortSignal, mode: RerankMode = 'sort'): Promise<{ list: Ranked[]; said: Sorted }> {
    const byId = new Map(list.map((r) => [passageId(held.rows[r.at]!), r]))
    const said = model ? await sortAgain(model, name, question, list.map((r) => passageOf(held.rows[r.at]!, r)), signal) : { problem: 'this platform has no model', spent: { tokens: 0, costUsd: 0 } }
    if (said.problem !== undefined) {
      if (mode === 'pick' && said.unnamed) return { list: [], said: { order: [], chosen: 0, read: said.unnamed.read, spent: said.spent, namedNothing: true } }
      return { list, said }
    }
    // the ones it named come first in its answer, and the ones it left out or was not shown follow
    return { list: (mode === 'pick' ? said.order.slice(0, said.chosen) : said.order).map((id) => byId.get(id)!), said }
  }

  /** The passages that fit a question best, with what each way of searching made of them. */
  async search(tenantId: string, base: string, question: string, o: Partial<SearchSettings> & { tags?: string[]; signal?: AbortSignal; model?: Model } = {}): Promise<KnowledgeAnswer> {
    const db = this.db(tenantId)
    const b = await this.base(db, base)
    const { tags, signal, model = this.o.model?.(tenantId), ...own } = o
    const s: SearchSettings = { ...b.settings.search, ...Object.fromEntries(Object.entries(own).filter(([, v]) => v !== undefined)) }
    const q = question.trim().slice(0, LONGEST_QUESTION)
    const warnings: string[] = []
    if (!q) return { found: false, passages: [], searched: s.methods, warnings: ['There was no question to search for.'] }
    const held = await this.index(tenantId, db, base, b)
    let methods = [...new Set(s.methods)]
    let vector: number[] | undefined
    if (methods.includes('meaning')) {
      const missing = held.rows.filter((r) => !r.embedding).length
      try {
        if (!b.settings.embedding) throw new Error('no embedding model is chosen')
        if (missing === held.rows.length && missing) throw new Error('the passages have no vectors yet')
        vector = await this.vectorOf(b.settings.embedding, q, signal)
        if (missing) warnings.push(`${missing} of ${held.rows.length} passages have no vector yet and were searched by words only.`)
      } catch (e) {
        signal?.throwIfAborted()
        // an answer from the words is better than a run that stops, and the run says what happened
        methods = methods.filter((m) => m !== 'meaning')
        if (!methods.length) methods = ['keyword', 'fuzzy']
        warnings.push(`Not searched by meaning: ${(e as Error).message}`)
      }
    }
    let list = order(held.index, q, { ...s, methods, vector, tags })
    let sorted: KnowledgeAnswer['sorted']
    let named = new Set<Ranked>()
    if (s.rerank && list.length) {
      const r = await this.sorted(held, list, model, s.rerank, q, signal, s.rerankMode)
      if (r.said.problem !== undefined) warnings.push(`Not sorted again by ${s.rerank}, so the order is that of the search: ${r.said.problem}`)
      else {
        list = r.list
        named = new Set(list.slice(0, r.said.chosen))
        sorted = { model: s.rerank, read: r.said.read, chosen: 0 }
        if (r.said.namedNothing) warnings.push(`${s.rerank} is set to pick and named none of the passages that the search found, so none is handed over.`)
        else if (!list.length) warnings.push(`${s.rerank} read ${r.said.read === 1 ? 'the one passage' : `the best ${r.said.read} passages`} that the search found and said that ${r.said.read === 1 ? 'it does not answer' : 'none of them answers'} this.`)
      }
    }
    const picked = pick(held.index, list, s)
    if (sorted) sorted.chosen = picked.filter((r) => named.has(r)).length
    return { found: picked.length > 0, passages: picked.map((r) => passageOf(held.rows[r.at]!, r)), searched: methods, warnings, ...(sorted ? { sorted } : {}) }
  }

  /**
   * What a box of a run may do with the documents. Who may read a base is decided here and nowhere else for boxes: the
   * scope comes from the engine, which knows the workflow and the customer of the run, and never from what a box or a
   * model put into the input of a tool. A refusal is an error without any content, and is not tried again.
   */
  reader(scope: ToolScope): KnowledgeReader {
    const rows = (only?: string) => this.db(scope.tenantId).query<{ name: string; title: string; customer: string | null; access: unknown }>('select name, title, customer, access from knowledge_bases where $1::text is null or name = $1 order by title, name', [only ?? null])
    return {
      search: async (base, question, o) => {
        const [b] = await rows(base)
        // one that is not there is told by the search itself, as before
        const why = b && refusal(b.name, b.customer, accessOf(b.access), scope)
        if (why) throw new PolicyBlocked(why)
        return this.search(scope.tenantId, base, question, o)
      },
      bases: async () => (await rows()).filter((b) => !refusal(b.name, b.customer, accessOf(b.access), scope)).map((b) => ({ name: b.name, title: b.title, ...(b.customer ? { customer: b.customer } : {}) })),
    }
  }

  // ---- questions with a known answer, to choose between ways of cutting and searching ----

  async questions(tenantId: string, base: string): Promise<KnowledgeQuestion[]> {
    const db = this.db(tenantId)
    await this.base(db, base)
    return (await db.query('select n, question, documents, quotes from knowledge_questions where base = $1 order by n', [base])).map((r) => ({ id: r.n, question: r.question, documents: r.documents, quotes: r.quotes }))
  }
  async addQuestion(tenantId: string, base: string, a: { question: string; documents: string[]; quotes?: { document: string; text: string; grade?: 1 | 2 }[] }): Promise<KnowledgeQuestion[]> {
    const db = this.db(tenantId)
    await this.base(db, base)
    const question = a.question.trim()
    if (!question) throw new BadRequestError('Write the question.')
    const known = new Set((await this.documents(tenantId, base)).map((d) => d.id))
    const quotes = (a.quotes ?? []).map((x) => ({ document: x.document, text: x.text.trim(), grade: x.grade ?? 2 }))
    const documents = [...new Set([...a.documents, ...quotes.map((x) => x.document)])]
    const unknown = documents.filter((d) => !known.has(d))
    if (unknown.length) throw new BadRequestError(`There is no document ${unknown.join(', ')} in this knowledge base.`)
    const have = await this.questions(tenantId, base)
    if (have.length >= MOST_QUESTIONS) throw new BadRequestError(`At most ${MOST_QUESTIONS} questions.`)
    if (quotes.length > MOST_QUOTES) throw new BadRequestError(`At most ${MOST_QUOTES} sentences for one question.`)
    for (const x of quotes) {
      const [d] = await db.query('select text from knowledge_documents where base = $1 and id = $2', [base, x.document])
      if (!x.text || !flat(d!.text).includes(flat(x.text))) throw new BadRequestError(`"${x.text.slice(0, 80)}" is not in ${x.document}. Copy the sentence as it is written there.`)
    }
    await db.query('insert into knowledge_questions (tenant_id, base, n, question, documents, quotes) values ($1,$2,(select coalesce(max(n),0)+1 from knowledge_questions where base = $2),$3,$4::jsonb,$5::jsonb)', [tenantId, base, question.slice(0, LONGEST_QUESTION), JSON.stringify(documents), JSON.stringify(quotes)])
    return this.questions(tenantId, base)
  }
  async dropQuestion(tenantId: string, base: string, id: number): Promise<KnowledgeQuestion[]> {
    await this.db(tenantId).query('delete from knowledge_questions where base = $1 and n = $2', [base, id])
    return this.questions(tenantId, base)
  }

  /**
   * How each way of cutting and searching does on the questions. Other ways of cutting are tried in memory, so nothing
   * is changed; by meaning only the passages as they are now can be tried, because others have no vectors. A model that
   * sorts again is asked only when `rerank` names it, once for each question, because that costs money.
   */
  async compare(tenantId: string, base: string, { signal, rerank }: { signal?: AbortSignal; rerank?: string } = {}): Promise<Comparison> {
    const db = this.db(tenantId)
    const b = await this.base(db, base)
    const questions = await this.questions(tenantId, base)
    if (!questions.length) throw new BadRequestError('Write a few questions first, each with the document that answers it.')
    const s = b.settings
    const warnings: string[] = []
    const held = await this.index(tenantId, db, base, b)
    let vectors: number[][] | undefined
    if (s.embedding && held.rows.some((r) => r.embedding)) {
      try {
        vectors = []
        for (let i = 0; i < questions.length; i += AT_ONCE) vectors.push(...(await this.o.embedder!.embed(s.embedding, questions.slice(i, i + AT_ONCE).map((q) => q.question), signal)).vectors.map(unit))
      } catch (e) {
        signal?.throwIfAborted()
        vectors = undefined
        warnings.push(`Search by meaning was not compared: ${(e as Error).message}`)
      }
    }
    const docs = (await this.sources(db, base)).filter((d) => d.enabled)
    const { right, gone, away } = rightOf(questions, docs)
    if (gone) warnings.push(goneWords(gone))
    if (away) warnings.push(awayWords(away))
    warnings.push(...apartWords(held.rows, right, 'as the documents are cut now'))
    const listsOf = (held: Pick<Held, 'index'>, methods: SearchMethod[]) => questions.map((q, i) => order(held.index, q.question, { ...s.search, methods, vector: vectors?.[i] }))
    const score = (held: Pick<Held, 'index' | 'rows'>, chunk: ChunkSettings, methods: SearchMethod[], current: boolean): WayScore =>
      ({ chunk, methods, rerank: null, context: held.rows.some((r) => r.context), current, passages: held.rows.length, ...scoresOf(held, right, listsOf(held, methods), s.search) })
    const same = (a: SearchMethod[]) => [...a].sort().join() === [...s.search.methods].sort().join()
    const wordWays: SearchMethod[][] = [['keyword'], ['keyword', 'fuzzy']]
    const allWays: SearchMethod[][] = [...wordWays, ...(vectors ? ([['meaning'], ['keyword', 'fuzzy', 'meaning']] as SearchMethod[][]) : [])]
    if (!allWays.some(same) && (vectors || !s.search.methods.includes('meaning'))) allWays.unshift(s.search.methods)
    const ways = allWays.map((m) => score(held, s.chunk, m, same(m)))
    const words = s.search.methods.filter((m) => m !== 'meaning')
    if (held.rows.some((r) => r.context)) {
      // what the lines are worth, for search by words. The vectors were made with them, so for meaning it cannot be told
      const rows = held.rows.map((r) => ({ ...r, context: null, embedding: null }))
      ways.push(score({ rows, index: indexOf(rows) }, s.chunk, words.length ? words : ['keyword', 'fuzzy'], false))
      warnings.push('Other ways of cutting were tried without the lines of context, because those belong to the passages as they are cut now.')
    }
    for (const by of CHUNK_WAYS.filter((w) => w !== s.chunk.by)) {
      const chunk = { ...s.chunk, by }
      const rows = docs.flatMap((d) => chunkText(d.source, chunk).map((c, i) => ({ ...c, document_id: d.id, n: i + 1, title: d.title, tags: d.tags, of: 1, embedding: null, context: null })))
      if (rows.length <= MOST_PASSAGES) ways.push(score({ rows, index: indexOf(rows) }, chunk, words.length ? words : ['keyword', 'fuzzy'], false))
    }
    if (!rerank) {
      if (s.search.rerank) warnings.push(`${s.search.rerank} was not asked here, because that costs money. These are the scores before it sorts.`)
      return { questions, ways, warnings }
    }
    const now = ways.find((w) => w.current)
    const methods = now?.methods ?? ['keyword', 'fuzzy']
    const lists = listsOf(held, methods)
    const { again, asked, why, none } = await this.sortEach(tenantId, held, questions, lists, rerank, signal, s.search.rerankMode)
    if (why && asked.failed === asked.calls) warnings.push(`${rerank} was not compared: ${why}`)
    else {
      if (none) warnings.push(namedNothingWords(none, asked.calls, rerank))
      if (why) warnings.push(`For ${asked.failed} of ${asked.calls} questions ${rerank} gave no usable answer, and the order of the search was kept: ${why}`)
      const mine = rerank === s.search.rerank
      if (mine && now) now.current = false
      const { reach, reachable } = scoresOf(held, right, lists, s.search)
      ways.push({ chunk: s.chunk, methods, rerank, context: held.rows.some((r) => r.context), current: mine, passages: held.rows.length, ...scoresOf(held, right, again, s.search), reach, reachable })
    }
    return { questions, ways, warnings, asked }
  }

  /** Has a model sort the list of every question, a few at a time. `why` is the last thing that went wrong. */
  private async sortEach(tenantId: string, held: Held, questions: KnowledgeQuestion[], lists: Ranked[][], model: string, signal?: AbortSignal, mode?: RerankMode) {
    const again = [...lists]
    const asked = { model, calls: 0, failed: 0, tokens: 0, costUsd: 0 }
    let why = ''
    let none = 0
    const todo = lists.flatMap((l, i) => (l.length ? [i] : []))
    // a model that answers none of the first ones will not answer the others either
    for (let at = 0; at < todo.length && (at === 0 || asked.failed < asked.calls); at += TOGETHER) {
      await Promise.all(todo.slice(at, at + TOGETHER).map(async (i) => {
        asked.calls++
        const r = await this.sorted(held, lists[i]!, this.o.model?.(tenantId), model, questions[i]!.question, signal, mode).catch((e) => {
          // the free scores are still worth showing when the limit of the day is reached
          if (!(e instanceof BudgetExceeded)) throw e
          return { list: lists[i]!, said: { problem: e.message, spent: { tokens: 0, costUsd: 0 } } }
        })
        again[i] = r.list
        asked.tokens += r.said.spent.tokens
        asked.costUsd += r.said.spent.costUsd
        if (r.said.problem !== undefined) { asked.failed++; why = r.said.problem }
        else if (r.said.namedNothing) none++
      }))
    }
    return { again, asked, why, none }
  }

  // ---- the test bench: two complete settings side by side, with what each one found, took and cost ----

  /**
   * Asks the saved questions under two settings and says what each one found. A side may cut another way: the documents
   * are then cut in memory, and the passages that are kept stay as they are. Nothing of the base is changed. Unlike
   * `compare`, a side that names a model to sort is asked once for each question, and a side that searches by meaning has
   * the embedding model make what it lacks (the vectors of the questions, and of passages that have none), for this run
   * only. Both can cost money, and the result says how much. With `save` the result is kept, the last ones of a base.
   */
  async bench(tenantId: string, base: string, o: { a: BenchSettings; b: BenchSettings; save?: boolean; by: string; signal?: AbortSignal }): Promise<BenchRun> {
    const db = this.db(tenantId)
    const b = await this.base(db, base)
    const questions = await this.questions(tenantId, base)
    if (!questions.length) throw new BadRequestError('Write a few questions first, each with the document that answers it.')
    const held = await this.index(tenantId, db, base, b)
    const docs = (await this.sources(db, base)).filter((d) => d.enabled)
    const { right, gone, away } = rightOf(questions, docs)
    const model = modelOf(b.settings.embedding)
    const [known] = model ? await db.query(`select strangers->'vectors' as vectors from knowledge_bases where name = $1 and strangers->>'model' = $2`, [base, model]) : []
    // both sides are checked and cut before either is run, so that nothing is paid for a run that is then refused
    const planA = this.benchPlan(b.settings, held, docs, 'A', o.a)
    const planB = this.benchPlan(b.settings, held, docs, 'B', o.b)
    const spent: BenchSpent = { tokens: 0, strangers: known?.vectors as number[][] | undefined }
    const run = (plan: BenchPlan) => this.benchSide(tenantId, b.settings, held, questions, right, plan, spent, o.signal)
    let a: Awaited<ReturnType<typeof run>>
    let bb: typeof a
    try {
      // one after the other, so that the time of one side is not the waiting for the other
      a = await run(planA)
      bb = await run(planB)
    } finally {
      // what was sent to the embedding model was sent, whether the vectors are kept or not, and also when the run stopped
      if (spent.tokens) await db.query('update knowledge_bases set embedded_tokens = embedded_tokens + $2 where name = $1', [base, spent.tokens])
    }
    for (const s of [a, bb]) {
      if (gone) s.side.warnings.push(goneWords(gone))
      if (away) s.side.warnings.push(awayWords(away))
    }
    const each = questions.map((q, i): BenchQuestion => {
      const answerable = right[i]!.length > 0
      const [pa, pb] = [a.handed[i]!, bb.handed[i]!]
      const [ra, rb] = [a.places[i]!, bb.places[i]!]
      // with an answer: the nearer the top the better, and not handed over at all is the worst. Without one: nothing is right
      const better = answerable ? (ra === rb ? 'same' : !ra ? 'b' : !rb ? 'a' : ra < rb ? 'a' : 'b') : (pa === 0) === (pb === 0) ? 'same' : pa === 0 ? 'a' : 'b'
      return { id: q.id, question: q.question, answerable, a: { rank: answerable ? ra : null, passages: pa }, b: { rank: answerable ? rb : null, passages: pb }, better }
    })
    const result = { a: a.side, b: bb.side, questions: each, better: { a: each.filter((x) => x.better === 'a').length, b: each.filter((x) => x.better === 'b').length, same: each.filter((x) => x.better === 'same').length } }
    if (!o.save) return { id: null, at: new Date().toISOString(), by: o.by, ...result }
    const [kept] = await db.query<{ n: number; created_at: string }>(
      `insert into knowledge_bench_runs (tenant_id, base, n, by, result) values ($1,$2,(select coalesce(max(n),0)+1 from knowledge_bench_runs where base = $2),$3,$4::jsonb) returning n, created_at`, [tenantId, base, o.by, JSON.stringify(result)])
    await db.query(`delete from knowledge_bench_runs where base = $1 and n not in (select n from knowledge_bench_runs where base = $1 order by n desc limit ${MOST_BENCH_RUNS})`, [base])
    return { id: kept!.n, at: iso(kept!.created_at), by: o.by, ...result }
  }

  /** The saved runs of the test bench, the newest first. */
  async benchRuns(tenantId: string, base: string): Promise<BenchRun[]> {
    const db = this.db(tenantId)
    await this.base(db, base)
    return (await db.query('select n, by, result, created_at from knowledge_bench_runs where base = $1 order by n desc', [base])).map((r) => ({ id: r.n, at: iso(r.created_at), by: r.by ?? '', ...(r.result as Omit<BenchRun, 'id' | 'at' | 'by'>) }))
  }

  /** The settings of one side, checked, and its passages. Asks no model. */
  private benchPlan(now: KnowledgeSettings, held: Held, docs: { id: string; title: string; tags: string[]; source: SourceText }[], label: string, given: BenchSettings): BenchPlan {
    const set = <V extends object>(v: V | undefined) => Object.fromEntries(Object.entries(v ?? {}).filter(([, x]) => x !== undefined)) as Partial<V>
    const chunk: ChunkSettings = { ...now.chunk, ...set(given.chunk) }
    const search: SearchSettings = { ...now.search, ...set(given.search) }
    search.methods = [...new Set(search.methods)]
    if (search.least === null) delete search.least
    if (chunk.overlap > chunk.size / 2) throw new BadRequestError(`Side ${label}: passages may repeat at most half of their size.`)
    if (!search.methods.length) throw new BadRequestError(`Side ${label}: choose at least one way to search.`)
    const meaning = search.methods.includes('meaning')
    if (meaning && (!now.embedding || !this.o.embedder)) throw new BadRequestError(`Side ${label} asks for search by meaning, and this collection has no embedding model. Choose one in its settings first, or take "meaning" out of this side.`)
    const warnings: string[] = []
    const sameCut = JSON.stringify(chunk) === JSON.stringify(now.chunk)
    let rows: PassageRow[] = held.rows
    if (!sameCut) {
      rows = docs.flatMap((d) => { const c = chunkText(d.source, chunk); return c.map((x, i) => ({ ...x, document_id: d.id, n: i + 1, title: d.title, tags: d.tags, of: c.length, embedding: null, context: null })) })
      if (rows.length > MOST_PASSAGES) throw new BadRequestError(`Side ${label} makes more than ${MOST_PASSAGES.toLocaleString('en-US')} passages. Use longer passages.`)
      if (held.rows.some((r) => r.context)) warnings.push('This side cuts another way, so it was tried without the lines of context: those belong to the passages as they are cut now.')
    }
    return { label, chunk, search, meaning, sameCut, rows, warnings }
  }

  private async benchSide(tenantId: string, now: KnowledgeSettings, held: Held, questions: KnowledgeQuestion[], right: RightSource[][], plan: BenchPlan, spent: BenchSpent, signal?: AbortSignal): Promise<{ side: BenchSide; places: number[]; handed: number[] }> {
    const { label, chunk, search, meaning, sameCut } = plan
    const warnings = [...plan.warnings]
    let rows = plan.rows
    let embeddedTokens = 0
    const embed = async (texts: string[]): Promise<number[][]> => {
      try {
        const r = await this.o.embedder!.embed(now.embedding!, texts, signal)
        spent.tokens += r.tokens
        embeddedTokens += r.tokens
        if (r.vectors.length !== texts.length || r.vectors.some((v) => !v?.length)) throw new Error('it did not answer with one vector for each text')
        return r.vectors.map(unit)
      } catch (e) {
        signal?.throwIfAborted()
        if (e instanceof BudgetExceeded) throw e
        throw new BadRequestError(`Side ${label}: the embedding model could not be used, so the test was not run to its end: ${(e as Error).message}`)
      }
    }
    // without these a side by meaning would count as found what the search will not count once the vectors are kept
    const measure = meaning && !spent.strangers
    if (measure) spent.strangers = await embed(STRANGERS)
    const lacking = meaning ? rows.filter((r) => !r.embedding) : []
    if (lacking.length) {
      // for this run only: nothing is kept, and the tokens are counted
      const made = new Map<PassageRow, number[]>()
      for (let i = 0; i < lacking.length; i += AT_ONCE) {
        const part = lacking.slice(i, i + AT_ONCE)
        const vectors = await embed(part.map((x) => asFound(x.title, x)))
        for (const [j, x] of part.entries()) made.set(x, vectors[j]!)
      }
      rows = rows.map((r) => (made.has(r) ? { ...r, embedding: made.get(r)! } : r))
      if (sameCut) warnings.push(`${lacking.length === 1 ? 'One passage had' : `${lacking.length} passages had`} no vector. ${lacking.length === 1 ? 'It got one' : 'They got one each'} for this run only.`)
    }
    warnings.push(...apartWords(rows, right, 'as this side cuts the documents'))
    // the index in memory was made with the sentences that were measured before, when there were any
    const index = rows === held.rows && !measure ? held.index : indexOf(rows, spent.strangers)
    const sorter = search.rerank ? this.o.model?.(tenantId) : undefined
    if (search.rerank && !sorter) warnings.push(`${search.rerank} was not asked, and the order of the search was kept: this platform has no model`)
    const asked = { calls: 0, failed: 0, none: 0, tokens: 0, costUsd: 0, why: '' }
    const lists: Ranked[][] = []
    const ms: number[] = []
    for (const q of questions) {
      const text = q.question.trim().slice(0, LONGEST_QUESTION)
      const from = performance.now()
      let vector: number[] | undefined
      if (meaning) {
        vector = (await embed([text]))[0]
      }
      let list = order(index, text, { ...search, vector })
      if (search.rerank && sorter && list.length) {
        asked.calls++
        const r = await this.sorted({ rows }, list, sorter, search.rerank, text, signal, search.rerankMode)
        asked.tokens += r.said.spent.tokens
        asked.costUsd += r.said.spent.costUsd
        if (r.said.problem !== undefined) { asked.failed++; asked.why = r.said.problem } else {
          list = r.list
          if (r.said.namedNothing) asked.none++
        }
      }
      ms.push(performance.now() - from)
      lists.push(list)
    }
    if (asked.failed) warnings.push(`For ${asked.failed} of ${asked.calls} questions ${search.rerank} gave no usable answer, and the order of the search was kept: ${asked.why}`)
    if (asked.none) warnings.push(namedNothingWords(asked.none, asked.calls, search.rerank!))
    const s = scoresOf({ index, rows }, right, lists, search)
    const handed = lists.map((l) => pick(index, l, search).length)
    return {
      places: s.places, handed,
      side: {
        chunk, search, passages: rows.length, answerable: s.answerable, unanswerable: s.unanswerable, right: s.right, recall: s.recall, mrr: s.mrr, ndcg: s.ndcg,
        nothing: handed.filter((n) => n === 0).length / handed.length, silent: s.silent,
        ms: { average: round2(ms.reduce((x, y) => x + y, 0) / ms.length), slowest: round2(Math.max(...ms)) },
        modelCalls: asked.calls, modelFailed: asked.failed, modelTokens: asked.tokens, costUsd: asked.costUsd, embeddedTokens, warnings,
      },
    }
  }
}

/** What answers each question: the sentences where some were given and are still in the document, else any passage of it. */
function rightOf(questions: KnowledgeQuestion[], docs: { id: string; source: SourceText }[]): { right: RightSource[][]; gone: number; away: number } {
  const texts = new Map(docs.map((d) => [d.id, flat(d.source.text)]))
  let gone = 0
  const away = questions.filter((q) => q.documents.some((d) => !texts.has(d))).length
  const right = questions.map((q) => q.documents.flatMap((document): RightSource[] => {
    const quotes = q.quotes.filter((x) => x.document === document)
    const there = quotes.filter((x) => texts.get(document)?.includes(flat(x.text)) ?? true)
    gone += quotes.length - there.length
    return there.length ? there.map((x) => ({ document, quote: x.text, grade: x.grade })) : [{ document, grade: 2 }]
  }))
  return { right, gone, away }
}
const awayWords = (n: number) => `${n === 1 ? 'A question is' : `${n} questions are`} answered by a document that is switched off or was removed. It is not searched, so no setting can find it, and the scores count it as not found. Switch the document on, or change the question.`

/** The warning for sentences that are in a document and in no one passage of it, which no search can then find. */
function apartWords(rows: PassageRow[], right: RightSource[][], how: string): string[] {
  const quoted = right.flat().filter((x) => x.quote !== undefined)
  const asCut = new Map<string, string[]>(quoted.map((x) => [x.document, []]))
  for (const r of rows) asCut.get(r.document_id)?.push(flat(textOf(r)))
  // a document that is off has no passages here, and that is not what this is about
  const n = quoted.filter((x) => asCut.get(x.document)!.length && !asCut.get(x.document)!.some((t) => t.includes(flat(x.quote!)))).length
  const them = n === 1 ? 'it' : 'them'
  return n ? [`${n === 1 ? 'A sentence that answers a question is' : `${n} sentences that answer a question are`} in no single passage ${how}, so no search can find ${them} and the scores count ${them} as not found. Give a shorter sentence, or look at another way of cutting.`] : []
}
const goneWords = (gone: number) => `${gone === 1 ? 'A sentence that answers a question is' : `${gone} sentences that answer a question are`} no longer in the document. Any passage of it counted instead.`
const namedNothingWords = (n: number, of: number, model: string) => `For ${n} of ${of} questions ${model} named none of the passages that the search found. It is set to pick, so none was handed over.`
const round2 =(n: number) => Math.round(n * 100) / 100

/**
 * Why a run may not read a base, or undefined when it may. The words name the base as the box named it and nothing of
 * what is in it: not its title, not the customer it belongs to, not a document.
 */
export function refusal(base: string, customer: string | null, access: KnowledgeAccess, scope: Pick<ToolScope, 'workflow' | 'customer'>): string | undefined {
  if (customer && scope.customer !== customer) return `The collection "${base}" belongs to one customer, and this run is ${scope.customer ? 'for another customer' : 'for no customer'}. It was not searched.`
  if (access.workflows && !access.workflows.includes(scope.workflow)) return `The workflow "${scope.workflow}" is not on the list of workflows that may search the collection "${base}". It was not searched.`
  return undefined
}

const passageId = (r: Pick<PassageRow, 'document_id' | 'n' | 'of'>) => (r.of > 1 ? `${r.document_id}#${r.n}` : r.document_id)
const indexOf = (rows: PassageRow[], strangers?: number[][]) => new PassageIndex(rows.map((r) => ({ id: passageId(r), document: r.document_id, tags: r.tags, head: headOf(r.title, r.heading), body: [r.context, textOf(r)].filter(Boolean).join('\n'), own: textOf(r), vector: r.embedding })), strangers)

/** What is handed over and cited: the words of the document, never the line of context. */
const textOf = (r: PassageRow) => [r.lead, r.text].filter(Boolean).join('\n')

/** What the lists a way of searching gave are worth, one list for each question. */
function scoresOf(held: Pick<Held, 'index' | 'rows'>, right: RightSource[][], lists: Ranked[][], o: SearchSettings): Omit<WayScore, 'chunk' | 'methods' | 'rerank' | 'context' | 'current' | 'passages'> {
  const handed = (list: Ranked[]) => list.map((r) => ({ document: held.rows[r.at]!.document_id, text: textOf(held.rows[r.at]!) }))
  const each = lists.map((list, i) => {
    const sources = right[i]!
    const far = handed(list.slice(0, REACH))
    const near = handed(pick(held.index, list, o))
    return { answer: sources.length > 0, place: sources.length ? placeOf(sources, near) : near.length ? 0 : 1, reachable: placeOf(sources, far), recall: recallAt(sources, near, o.take), ndcg: ndcgAt(sources, near, o.take), reach: recallAt(sources, far, REACH) }
  })
  const answered = each.filter((x) => x.answer)
  const open = each.filter((x) => !x.answer)
  return {
    right: each.filter((x) => x.place).length, answerable: answered.length, unanswerable: open.length,
    recall: mean(answered.map((x) => x.recall)), ndcg: mean(answered.map((x) => x.ndcg)), silent: mean(open.map((x) => x.place)), reach: mean(answered.map((x) => x.reach)),
    mrr: mean(answered.map((x) => (x.place ? 1 / x.place : 0))), places: each.map((x) => x.place), reachable: each.map((x) => x.reachable),
  }
}

/**
 * The detail `url` of a document as a link that may be shown to a customer: an http or https address and nothing
 * else. A detail is free text that a person typed, so an address such as `javascript:` is never handed on, and what is
 * handed on is the address as a browser writes it, with quotation marks and angle brackets encoded. One with a control
 * character or a mark that turns the reading direction is not handed on.
 */
export function linkOf(url: string | null | undefined): string | undefined {
  const u = url?.trim()
  if (!u || !/^https?:\/\/[^\s/]/i.test(u) || /[\s\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(u)) return undefined
  try {
    const parsed = new URL(u)
    return ['http:', 'https:'].includes(parsed.protocol) && !/["<>]/.test(parsed.href) ? parsed.href : undefined
  } catch {
    return undefined
  }
}

function passageOf(r: PassageRow, f: Ranked): KnowledgePassage {
  const round = (n: number) => Math.round(n * 1000) / 1000
  const link = linkOf(r.url)
  return {
    id: passageId(r), document: r.document_id, title: r.title, ...(r.heading ? { heading: r.heading } : {}), page: r.page,
    text: textOf(r), match: round(f.match),
    by: Object.fromEntries(SEARCH_METHODS.flatMap((m) => (f.by[m] ? [[m, { rank: f.by[m]!.rank, score: round(f.by[m]!.score) }]] : []))),
    ...(link ? { link } : {}),
  }
}
