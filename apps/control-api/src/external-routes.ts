import type { Context, Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import { ConflictError, NotFoundError } from '@ap/core'
import type { KnowledgeBase, KnowledgeDocument } from '@ap/documents'
import { hasRedaction, recording, type Assistant, type AssistantStep, type Audience, type ConversationTurn, type KnowledgeAnswer, type KnowledgePassage, type StepView } from '@ap/ports'
import { AssistantService, STILL_ANSWERING, cannotKeep, conversationFor, stepFor, viewFor } from '@ap/services'
import { HttpError, keyOf, type KeyCaller } from './context.ts'
import { Chunk, Details, NewDocument, Search, Tags, documentData } from './knowledge-routes.ts'
import type { Platform } from './platform.ts'
import type { RouteKit } from './quality-routes.ts'

/** The longest customer key a collection keeps (`customerOf` in the knowledge store cuts there). */
const LONGEST_CUSTOMER = 120
/** How often a streamed answer looks at its run. */
const LOOK_EVERY_MS = 150
/** The events of a run after which the turn may have its answer. */
const STOPS = ['run.finished', 'run.failed', 'run.cancelled', 'run.waiting']

const NewCollection = z.object({ title: z.string().max(200), name: z.string().max(60).optional(), customer: z.string().max(LONGEST_CUSTOMER).nullable().optional(), details: Details.optional() }).strict()
// a key sets how a collection is cut and searched. Which models it uses (to sort again, for vectors, for lines of
// context) costs the client money and is chosen in the console, so `rerank` is not among the fields
const CollectionChange = z.object({
  title: z.string().max(200).optional(),
  settings: z.object({ chunk: Chunk.partial().strict().optional(), search: Search.omit({ rerank: true }).partial().strict().optional() }).strict().optional(),
}).strict()
// the id of a document is part of the place where its file is kept: one made of dots alone would point beside that place
const DocumentId = z.string().max(80).regex(/^(?!\.+$)[\w.-]+$/, 'The id of a document may have letters, digits, dots, dashes and underscores, and not dots alone.')
const AddDocument = NewDocument.extend({ id: DocumentId.optional() })
const ReplaceDocument = NewDocument.omit({ id: true })
// no settings of its own: a search from outside is the search the collection is set to
const Question = z.object({ question: z.string().min(1).max(10_000), tags: Tags.optional(), take: z.number().int().min(1).max(20).optional() }).strict()
const Ask = z.object({ message: z.string().min(1).max(20_000), conversation: z.string().max(100).optional(), customer: z.string().max(200).optional() }).strict()
const AssistantChange = z.object({ title: z.string().max(200).optional(), settings: z.record(z.string(), z.unknown()).optional() }).strict()

/**
 * The settings of an assistant that a key may change: how it speaks and what it shows. What it may read and call
 * (`knowledge`, `customerKnowledge`, `tables`, `tools`), its model, who is asked at a handover and the switch for
 * other products are not here. With them a key could give an assistant a collection the key itself may not reach,
 * and read it through a chat turn.
 */
const SETTINGS_FROM_OUTSIDE = ['instructions', 'nothingFound', 'grounded', 'followUps', 'history', 'maxSteps', 'show', 'handover']
const HANDOVER_FROM_OUTSIDE = ['whenAsked', 'afterMisses', 'topics', 'message']

/** A collection as a key sees it. Built field by field, like the views of a turn: a new field of a base is in no answer until it is written here. */
function collectionFor(view: Audience, b: KnowledgeBase, withSettings: boolean) {
  return {
    name: b.name, title: b.title, customer: b.customer, documents: b.documents, passages: b.passages, updatedAt: b.updatedAt,
    ...(withSettings ? { details: b.details, settings: { chunk: b.settings.chunk, search: b.settings.search }, meaning: !!b.settings.embedding } : {}),
    // which workflows may search it, the models it uses and what they took so far: for the client's own people
    ...(withSettings && view === 'admin' ? { access: b.access, embedding: b.settings.embedding, context: b.settings.context, withoutVector: b.withoutVector, withoutContext: b.withoutContext, embeddedTokens: b.embeddedTokens, contextTokens: b.contextTokens, contextUsd: b.contextUsd } : {}),
  }
}

/** A document as a key sees it. Who added it is an account of the client, so only a key with the admin view learns it. */
function documentFor(view: Audience, d: KnowledgeDocument) {
  return {
    id: d.id, title: d.title, filename: d.filename, tags: d.tags, enabled: d.enabled, status: d.status, version: d.version, details: d.details,
    characters: d.characters, passages: d.passages, sha256: d.sha256, updatedAt: d.updatedAt,
    ...(view === 'admin' ? { addedBy: d.addedBy, warnings: d.warnings, withoutVector: d.withoutVector, withoutContext: d.withoutContext } : {}),
  }
}

/** What a search found, as a key sees it. How well a passage matched, which search found it and what a model made of the list are for an admin key only. */
function foundFor(view: Audience, a: KnowledgeAnswer) {
  if (view === 'admin') return a
  const passage = (p: KnowledgePassage & { link?: string }) => ({ id: p.id, document: p.document, title: p.title, ...(p.heading ? { heading: p.heading } : {}), page: p.page, text: p.text, ...(p.link ? { link: p.link } : {}) })
  return { found: a.found, passages: a.passages.map(passage) }
}

const assistantFor = (view: Audience, a: Assistant) =>
  view === 'admin' ? { name: a.name, title: a.title, settings: a.settings, workflow: a.workflow, revision: a.revision, createdAt: a.createdAt, updatedAt: a.updatedAt } : { name: a.name, title: a.title }

/**
 * A call that a run has made, as a step of a streamed answer. Only what kind of call it was and its name: the data of
 * the event holds prompts, passages and answers, and none of it is passed on. Other events are no step.
 */
export function liveStep(e: { type: string; data?: unknown }): AssistantStep | undefined {
  const d = (e.data ?? {}) as { name?: unknown; input?: { base?: unknown } }
  const name = typeof d.name === 'string' ? d.name : ''
  if (e.type === 'call.model') return { kind: 'model', name, detail: '' }
  if (e.type !== 'call.tool') return undefined
  if (name === 'search-knowledge') return { kind: 'search', name: typeof d.input?.base === 'string' ? d.input.base : '', detail: '' }
  return { kind: 'tool', name, detail: '' }
}

/**
 * What another product calls with a key, all under /v1/x. The guard has checked the key and its scope and has set the
 * workspace from it. Everything else the key decides is checked here, in one place for collections (`collection`), one
 * for assistants (`assistant`) and one for conversations (`conversation`):
 *
 * - `bases` and `assistants` of the key, when set, are the only ones it reaches;
 * - a collection or an assistant with `api` off is not there, and neither is an assistant that is set to read a
 *   collection the key may not reach;
 * - a key that speaks for one customer reads that customer's collections and the client's own ones, changes only that
 *   customer's (and no assistant), and reaches only that customer's conversations;
 * - the view of the key (`customer` unless it says `admin`) says how much of a reply leaves: every turn goes through `viewFor`.
 *
 * What a key may not reach answers 404 in the words of what does not exist, so a key that reads learns nothing from
 * the difference. One thing it can still learn: names of collections are one per workspace, so a key with
 * `settings.write` that tries to make a collection finds out that a name is taken (not by whom, and not what is in
 * it). See "What a key reaches" in docs/external-api.md.
 */
export function mountExternal<E extends { Variables: { tenant: string; role: string; actor: string } }>(app: Hono<E>, p: Platform, k: Pick<RouteKit<E>, 't' | 'json'>): void {
  const s = p.knowledge
  // A zero character cannot be kept in a text of the database, and neither can half of a character pair (`\ud800`
  // with no other half next to it), and the database says so in its own words. A name or an id in the address of a
  // call, a value of its query or a text of its body that holds one is refused here in plain words, before anything
  // is read, written or counted. `%00` in an address is a zero character by the time it is read.
  const q = (c: Context<E>, name: string) => {
    const address = [...Object.values(c.req.param() as Record<string, string>), ...Object.values(c.req.query())]
    const why = unkept(address)
    if (why) throw new HttpError(400, why)
    return c.req.param(name)!
  }
  const viewOf = (key: KeyCaller): Audience => (key.view === 'admin' ? 'admin' : 'customer')
  /**
   * What a key that made or changed a collection is told of it. The scope to change settings is not the scope to read
   * them: the settings are in the answer only for a key that could also read them, and the counts of documents only
   * for a key that could list the collections.
   */
  const changedFor = (key: KeyCaller, b: KnowledgeBase) =>
    key.scopes.includes('settings.read') ? collectionFor(viewOf(key), b, true)
      : key.scopes.includes('documents.read') ? collectionFor(viewOf(key), b, false)
        : { name: b.name, title: b.title, customer: b.customer, updatedAt: b.updatedAt }
  const body = async <T>(c: Context<E>, schema: z.ZodType<T>): Promise<T> => {
    const b = await k.json<T>(c, schema)
    const why = unkept(b)
    if (why) throw new HttpError(400, why)
    return b
  }

  // ---- who may reach what ----

  const sees = (key: KeyCaller, b: { name: string; customer: string | null; api: boolean }) =>
    b.api && (key.bases === null || key.bases.includes(b.name)) && (key.customer === null || b.customer === null || b.customer === key.customer)

  /**
   * The collection in the path, when this key may reach it. `write`: a key that speaks for one customer changes only
   * the collections of that customer. The client's own ones it may read, and it is told so (403).
   */
  const collection = async (c: Context<E>, how: 'read' | 'write') => {
    const key = keyOf(c)
    const name = q(c, 'name')
    const gone = new HttpError(404, `There is no collection of documents called "${name}".`)
    const b = await s.ownership(k.t(c), name).catch((e) => { throw e instanceof NotFoundError ? gone : e })
    if (!sees(key, b)) throw gone
    if (how === 'write' && key.customer !== null && b.customer !== key.customer) throw new HttpError(403, 'This key speaks for one customer. It may change only the collections of that customer.')
    return { key, name, view: viewOf(key) }
  }

  const noAssistant = (name: string) => new HttpError(404, `no assistant "${name}"`)
  /**
   * An assistant answers from the collections it is set to read, so a chat turn could read out what the collection
   * routes refuse. A key therefore reaches an assistant only when every collection in its `knowledge` setting is open
   * to other products and, when the key has a list of collections, is on that list. (The collections of the customer
   * of a turn, which `customerKnowledge` adds, follow the customer and are not looked at here.)
   */
  const reaches = async (tenant: string, key: KeyCaller, a: Assistant): Promise<boolean> => {
    if (a.settings.api !== true || (key.assistants !== null && !key.assistants.includes(a.name))) return false
    if (key.bases !== null && !a.settings.knowledge.every((b) => key.bases!.includes(b))) return false
    // a name with no collection behind it reads nothing, so it closes nothing
    const open = await Promise.all(a.settings.knowledge.map((b) => s.ownership(tenant, b).then((o) => o.api, (e) => { if (e instanceof NotFoundError) return true; throw e })))
    return open.every(Boolean)
  }
  const assistantOf = async (tenant: string, key: KeyCaller, name: string): Promise<Assistant | undefined> => {
    const a = await p.assistants.get(tenant, name).catch((e) => { if (e instanceof NotFoundError) return undefined; throw e })
    return a && (await reaches(tenant, key, a)) ? a : undefined
  }
  /**
   * What a turn for this key reads of the customer's own collections. An assistant with `customerKnowledge` reads every
   * collection of the customer of the turn, also one that is closed to other products or not on the list of the key:
   * the answer would read it out. When there is such a collection, the turn is told to read the customer's other ones
   * by name and to look for no more. Undefined: nothing of the customer is closed to this key, and the settings stand.
   * `customer` is the customer the turn will run for: the one the call names or, for a later message that names none,
   * the one of the conversation.
   */
  const readsFor = async (tenant: string, key: KeyCaller, a: Assistant, customer: string | undefined) => {
    if (!a.settings.customerKnowledge || customer === undefined) return undefined
    const own = (await s.list(tenant)).filter((b) => b.customer === customer)
    const open = own.filter((b) => b.api && (key.bases === null || key.bases.includes(b.name)))
    return open.length === own.length ? undefined : { knowledge: [...a.settings.knowledge, ...open.map((b) => b.name)], customerKnowledge: false }
  }

  /** The assistant in the path, when it is open to other products and this key may reach it. */
  const assistant = async (c: Context<E>) => {
    const key = keyOf(c)
    const a = await assistantOf(k.t(c), key, q(c, 'name'))
    if (!a) throw noAssistant(q(c, 'name'))
    return { key, a, view: viewOf(key) }
  }

  /**
   * The customer a call is for. A key that speaks for one customer is for that one, and a call that names another is
   * refused. Any other key may name the customer: the other product's server vouches for its user.
   */
  const customerOf = (key: KeyCaller, named: string | undefined): string | undefined => {
    const given = named?.trim() || undefined
    if (key.customer !== null && given !== undefined && given !== key.customer) throw new HttpError(403, 'This key speaks for one customer. Leave "customer" out, or send that customer.')
    return key.customer ?? given
  }

  /**
   * A conversation is kept under its customer key after the recording rules of the workspace have been applied. A key
   * that those rules change (an email address becomes `[REDACTED_EMAIL]`) would be kept the same for every such
   * customer, and one of them could go on with the conversation of another. So such a key starts no turn here.
   */
  const recordable = async (tenant: string, customer: string | undefined) => {
    if (customer === undefined) return
    const safe = await recording(p.root.forTenant(tenant), tenant)
    if (hasRedaction(customer) || safe.text(customer) !== customer) {
      throw new HttpError(400, 'This customer key is not kept as it is written by the recording rules of the workspace (it looks like an email address, a card number or another value that is never recorded). Use the id of the customer, not a personal detail.')
    }
  }

  /**
   * Whether this key may reach a conversation: it is of an assistant the key reaches (and of `of`, when the path names
   * the assistant), and of the customer the call is for. Read before anything is done with the conversation. Every
   * "no" is the same 404.
   */
  const conversation = async (tenant: string, key: KeyCaller, id: string, customer: string | undefined, of?: string) => {
    const gone = new HttpError(404, `no conversation "${id}"`)
    const [row] = await p.root.forTenant(tenant).query<{ assistant: string; customer: string | null; status: string }>('select assistant, customer, status from conversations where id = $1', [id])
    if (!row || (of !== undefined && row.assistant !== of)) throw gone
    // a customer key that the recording rules changed is nobody's to claim (see `recordable`)
    if (customer !== undefined && (row.customer !== customer || hasRedaction(row.customer))) throw gone
    if (!(await assistantOf(tenant, key, row.assistant))) throw gone
    return row
  }

  /**
   * Turns as they may be given to this key. A turn that somebody else started (in the console, or with a wider key)
   * may have read a collection this key does not reach: one off its list, one that is closed to other products, or
   * one that is gone by now. Of such a turn the key is given no source of that collection, no step that searched it
   * and no detail of any other step, because a detail can repeat what was read. The text of the answer stays: it is
   * what the customer was told. Asked once for a call, so a collection is looked up once.
   */
  const turnsFor = (tenant: string, key: KeyCaller) => {
    const known = new Map<string, Promise<boolean>>()
    const reached = (name: string): Promise<boolean> => {
      if (!known.has(name)) known.set(name, s.ownership(tenant, name).then((b) => sees(key, b), (e) => { if (e instanceof NotFoundError) return false; throw e }))
      return known.get(name)!
    }
    const narrowed = async (turn: ConversationTurn): Promise<ConversationTurn> => {
      const reply = turn.reply
      if (!reply) return turn
      const searched = (reply.steps ?? []).filter((x) => x.kind === 'search').map((x) => x.name)
      const names = [...new Set([...(reply.sources ?? []).map((x) => x.base), ...searched])]
      const closed = new Set<string>()
      for (const name of names) if (!(await reached(name))) closed.add(name)
      if (!closed.size) return turn
      const sources = (reply.sources ?? []).filter((x) => !closed.has(x.base))
      const left = new Set(sources.map((x) => x.n))
      const steps = (reply.steps ?? [])
        // the step that lists the collections of the customer names them all
        .filter((x) => !(x.kind === 'search' && closed.has(x.name)) && !(x.kind === 'tool' && x.name === 'list-knowledge'))
        .map((x) => ({ ...x, detail: '' }))
      return { ...turn, reply: { ...reply, sources, cites: (reply.cites ?? []).filter((n) => left.has(n)), steps } }
    }
    return { reached, narrowed }
  }

  // ---- collections of documents ----

  app.get('/v1/x/collections', async (c: Context<E>) => {
    const key = keyOf(c)
    return c.json({ collections: (await s.list(k.t(c))).filter((b) => sees(key, b)).map((b) => collectionFor(viewOf(key), b, false)) })
  })

  app.post('/v1/x/collections', async (c: Context<E>) => {
    const key = keyOf(c)
    const b = await body(c, NewCollection)
    const named = b.customer?.trim() || null
    if (key.customer !== null && b.customer !== undefined && named !== key.customer) throw new HttpError(403, 'This key speaks for one customer. Leave "customer" out, or send that customer.')
    const customer = key.customer ?? named
    if (customer && customer.length > LONGEST_CUSTOMER) throw new HttpError(400, `A collection keeps a customer key of at most ${LONGEST_CUSTOMER} characters. The customer of this key is longer.`)
    // a key with a list of collections reaches nothing else, so it cannot make what it could not open afterwards
    if (key.bases !== null && (!b.name || !key.bases.includes(b.name))) throw new HttpError(403, 'This key reaches only the collections on its list. Send the "name" of one of them that does not exist yet.')
    // open to other products from the start: the key that made it has to reach it
    const made = await s.create(k.t(c), { title: b.title, name: b.name, customer, details: b.details, api: true }, c.get('actor')).catch(async (e) => {
      if (!(e instanceof ConflictError)) throw e
      // The name is taken: names are one per workspace. That a collection has it is said only to a key that sees that
      // collection. Any other key is told that the name cannot be used, in words that are the same whoever has it.
      const name = b.name ?? /"([^"]+)"/.exec(e.message)?.[1]
      const taker = name ? await s.ownership(k.t(c), name).catch(() => undefined) : undefined
      if (taker && sees(key, taker)) throw e
      throw new HttpError(400, b.name ? `A collection cannot be called "${b.name}" in this workspace. Choose another name.` : 'The name that is made from this title cannot be used in this workspace. Send a "name" of your own with the title.')
    })
    return c.json(changedFor(key, made), 201)
  })

  app.get('/v1/x/collections/:name', async (c: Context<E>) => {
    const { name, view } = await collection(c, 'read')
    return c.json(collectionFor(view, await s.get(k.t(c), name), true))
  })

  // the title, and how it is cut and searched. Whose it is, who may search it and the switch for other products stay with the console
  app.patch('/v1/x/collections/:name', async (c: Context<E>) => {
    const { name } = await collection(c, 'write')
    const b = await body(c, CollectionChange)
    return c.json(changedFor(keyOf(c), await s.configure(k.t(c), name, { title: b.title, settings: b.settings }, c.get('actor'))))
  })

  app.get('/v1/x/collections/:name/documents', async (c: Context<E>) => {
    const { name, view } = await collection(c, 'read')
    return c.json({ documents: (await s.documents(k.t(c), name)).map((d) => documentFor(view, d)) })
  })

  app.post('/v1/x/collections/:name/documents', async (c: Context<E>) => {
    const { name, view } = await collection(c, 'write')
    const { encoding, data, ...b } = await body(c, AddDocument)
    return c.json(documentFor(view, await s.add(k.t(c), name, { ...b, data: documentData({ data, encoding }) }, c.get('actor'))), 201)
  })

  app.get('/v1/x/collections/:name/documents/:id', async (c: Context<E>) => {
    const { name, view } = await collection(c, 'read')
    const d = await s.document(k.t(c), name, q(c, 'id'))
    return c.json({
      ...documentFor(view, d), text: d.text,
      // a line of context is what a model wrote about the passage, not the document
      passages: d.chunks.map((x, i) => ({ n: i + 1, heading: x.heading, page: x.page, text: [x.lead, x.text].filter(Boolean).join('\n'), ...(view === 'admin' && x.context ? { context: x.context } : {}) })),
    })
  })

  // other content under the same id: the content it takes the place of is kept as a version
  app.put('/v1/x/collections/:name/documents/:id', async (c: Context<E>) => {
    const { name, view } = await collection(c, 'write')
    const id = DocumentId.parse(q(c, 'id'))
    const { encoding, data, ...b } = await body(c, ReplaceDocument)
    if (!(await s.documents(k.t(c), name)).some((d) => d.id === id)) throw new HttpError(404, `There is no document "${id}" in this collection.`)
    return c.json(documentFor(view, await s.add(k.t(c), name, { ...b, id, data: documentData({ data, encoding }) }, c.get('actor'))))
  })

  app.delete('/v1/x/collections/:name/documents/:id', async (c: Context<E>) => {
    const { name } = await collection(c, 'write')
    await s.drop(k.t(c), name, q(c, 'id'), c.get('actor'))
    return c.json({ ok: true })
  })

  app.post('/v1/x/collections/:name/reindex', async (c: Context<E>) => {
    const { name } = await collection(c, 'write')
    const { document } = await body(c, z.object({ document: z.string().min(1).max(80).optional() }).strict())
    return c.json(await s.reindex(k.t(c), name, { document, signal: c.req.raw.signal }, c.get('actor')))
  })

  app.post('/v1/x/collections/:name/search', async (c: Context<E>) => {
    const { name, view } = await collection(c, 'read')
    const b = await body(c, Question)
    return c.json(foundFor(view, await s.search(k.t(c), name, b.question, { tags: b.tags, take: b.take, signal: c.req.raw.signal })))
  })

  // ---- assistants ----

  app.get('/v1/x/assistants', async (c: Context<E>) => {
    const key = keyOf(c)
    const all = await p.assistants.list(k.t(c))
    const reached = await Promise.all(all.map((a) => reaches(k.t(c), key, a)))
    return c.json({ assistants: all.filter((_, i) => reached[i]).map((a) => assistantFor(viewOf(key), a)) })
  })

  app.get('/v1/x/assistants/:name', async (c: Context<E>) => {
    const { a, view } = await assistant(c)
    return c.json(assistantFor(view, a))
  })

  app.patch('/v1/x/assistants/:name', async (c: Context<E>) => {
    const { key, a, view } = await assistant(c)
    if (view !== 'admin') throw new HttpError(403, 'Changing an assistant needs a key with the admin view.')
    // an assistant is the client's own and talks to every customer, as a collection with no customer is read by all
    if (key.customer !== null) throw new HttpError(403, 'This key speaks for one customer. It cannot change an assistant, which answers every customer.')
    const b = await body(c, AssistantChange)
    const given = b.settings ?? {}
    const handover = given.handover && typeof given.handover === 'object' && !Array.isArray(given.handover) ? Object.keys(given.handover) : []
    const refused = [...Object.keys(given).filter((x) => !SETTINGS_FROM_OUTSIDE.includes(x)), ...handover.filter((x) => !HANDOVER_FROM_OUTSIDE.includes(x)).map((x) => `handover.${x}`)]
    if (refused.length) throw new HttpError(403, `A key cannot change: ${refused.join(', ')}. What an assistant may read and call, its model, who takes over and the switch for other products are set in the console.`)
    const changed = await p.assistants.update(k.t(c), a.name, { title: b.title, settings: b.settings }, c.get('actor'))
    // reading an assistant takes the scope `chat`: a key that may only change settings is not given them back
    return c.json(key.scopes.includes('chat') ? assistantFor(view, changed) : { name: changed.name, title: changed.title })
  })

  /**
   * One message of a customer. The answer is the conversation and the turn of the assistant, as the view of the key
   * allows. With `Accept: text/event-stream` the answer comes as events: `started`, a `step` for each call the run
   * makes, `answer`, `done`. There is no stream of the words of the answer: the models are asked for whole answers.
   */
  app.post('/v1/x/assistants/:name/ask', async (c: Context<E>) => {
    const { key, a, view } = await assistant(c)
    const tenant = k.t(c)
    const b = await body(c, Ask)
    // what `ask` of the assistant service refuses of a message is said here first, in its words, before a turn of the
    // day is taken: a message that cannot be answered takes none
    if (b.message.trim() === '') throw new HttpError(400, 'Write a message.')
    const customer = customerOf(key, b.customer)
    await recordable(tenant, customer)
    const kept = b.conversation ? await conversation(tenant, key, b.conversation, customer, a.name) : undefined
    if (kept?.status === 'closed') throw new HttpError(409, 'This conversation is closed.')
    // a conversation whose customer key the recording rules changed is nobody's to go on with (see `recordable`)
    if (customer === undefined && kept?.customer && hasRedaction(kept.customer)) throw new HttpError(400, 'Name the customer of this conversation.')
    // a later message may leave the customer out: the turn is then for the customer the conversation was started with
    const readFor = customer ?? kept?.customer ?? undefined
    // the answer to the message before is still being written: refused here, before a turn of the day is taken. Many
    // such messages at once would else each take a turn for a moment, and a message of the same moment that could be
    // answered would be told that the day is used up
    if (b.conversation && (await p.assistants.answering(tenant, b.conversation))) throw new ConflictError(STILL_ANSWERING)
    // counted before the turn starts, so that two calls at once cannot both take the last turn of the day. The day is
    // read once: a turn that is given back goes to the day it was counted on, also when midnight passes in between
    const reads = await readsFor(tenant, key, a, readFor)
    const day = p.apiKeys.day()
    if (!(await p.apiKeys.take(tenant, key.id, day))) throw new HttpError(429, 'This key has used its chat turns for today. The count starts again at midnight UTC.')
    const streamed = (c.req.header('accept') ?? '').includes('text/event-stream')
    // for a stream the turn is only started here, and the loop below waits for it: `ask` itself says nothing until it is done
    const service = streamed ? new AssistantService({ ...p.assistants.deps, kick: undefined, waitMs: 0 }) : p.assistants
    let started = false
    const asked = { message: b.message, conversation: b.conversation, customer, by: c.get('actor'), reads, started: () => { started = true } }
    // A message that fails before a run exists for it leaves nothing behind, so its turn of the day is given back,
    // whatever the failure was: two messages that passed the look above at the same moment and this one lost, a
    // workflow that is not live, a text that cannot be kept. Once a run exists the turn stays counted.
    const r = await service.ask(tenant, a.name, asked).catch(async (e) => {
      if (!started) await p.apiKeys.untake(tenant, key.id, day)
      throw e
    })
    const mine = turnsFor(tenant, key)
    const answer = async (conv: typeof r.conversation, settings: typeof r.settings, turn: ConversationTurn) => ({ conversation: conversationFor(view, conv), turn: viewFor(settings, view, await mine.narrowed(turn)) })
    // 202: the run took longer than a call waits. The turn is pending, and reading it later finishes it
    if (!streamed) return c.json(await answer(r.conversation, r.settings, r.turn), r.turn.status === 'pending' ? 202 : 200)

    const { kick, waitMs } = p.assistants.deps
    const runId = r.turn.runId
    return streamSSE(c, async (stream) => {
      // no id on an event: the number of a run event says how much the run did, which a customer key is not told
      const send = (event: string, data: unknown) => stream.writeSSE({ event, data: JSON.stringify(data) })
      // What goes wrong while the stream is open is caught here and not left to the stream itself, which would send
      // the words of the error (they can name a run, a table or a statement) to whoever holds the key.
      try {
        await send('started', await answer(r.conversation, r.settings, r.turn))
        const until = Date.now() + (waitMs ?? 60_000)
        let turn = r.turn
        let after = 0
        let ended = false
        let working = false
        while (turn.status === 'pending' && runId && !stream.aborted) {
          // with the worker in this process, a pass of it goes on while this loop reads what the run has done so far
          if (kick && !working) {
            working = true
            void kick().catch(() => false).finally(() => { working = false })
          }
          for (const e of await p.services.runs.eventsAfter(tenant, runId, after)) {
            after = e.seq
            ended ||= STOPS.includes(e.type)
            const step = liveStep(e)
            // the name of a search step is the collection it searched
            if (step?.kind === 'search' && step.name && !(await mine.reached(step.name))) continue
            if (step) await send('step', withoutEmptyDetail(stepFor(r.settings, view, step)))
          }
          const late = Date.now() >= until
          // a run that waits may wait for something other than a person: then the turn stays pending and this looks again
          if (ended || late) turn = await p.assistants.settle(tenant, runId)
          if (late || turn.status !== 'pending') break
          await stream.sleep(LOOK_EVERY_MS)
        }
        if (stream.aborted) return
        // read again: the conversation may wait for a person now, and the settings of now say what is shown
        const now = await p.assistants.conversation(tenant, r.conversation.id)
        turn = now.turns.find((t) => t.id === r.turn.id) ?? turn
        await send('answer', await answer(now.conversation, now.settings, turn))
        // `pending`: the time limit passed first. The turn is read later with GET /v1/x/conversations/:id/turns/:turn
        await send('done', { status: turn.status })
      } catch (error) {
        p.log.error('a streamed answer failed', { workspace: tenant, run: runId, error })
        // the same words whatever went wrong. The turn is kept: it is read with GET /v1/x/conversations/:id/turns/:turn
        await send('error', { status: 'failed' }).catch(() => undefined)
      }
    }, async (error) => p.log.error('a streamed answer failed', { workspace: tenant, run: runId, error }))
  })

  // ---- conversations ----

  /** The conversation in the path for this key, brought up to date. An unbound key may name the customer it asks for in `?customer=`. */
  const read = async (c: Context<E>) => {
    const key = keyOf(c)
    const tenant = k.t(c)
    await conversation(tenant, key, q(c, 'id'), customerOf(key, c.req.query('customer')))
    return { view: viewOf(key), r: await p.assistants.conversation(tenant, q(c, 'id')), mine: turnsFor(tenant, key) }
  }

  app.get('/v1/x/conversations/:id', async (c: Context<E>) => {
    const { view, r, mine } = await read(c)
    const turns: ConversationTurn[] = []
    for (const t of r.turns) turns.push(await mine.narrowed(t))
    return c.json({ conversation: conversationFor(view, r.conversation), turns: turns.map((t) => viewFor(r.settings, view, t)) })
  })

  // one turn, by its id or its number. This is how a turn that was still pending is read when it is done
  app.get('/v1/x/conversations/:id/turns/:turn', async (c: Context<E>) => {
    const { view, r, mine } = await read(c)
    const wanted = q(c, 'turn')
    const turn = r.turns.find((t) => t.id === wanted || String(t.n) === wanted)
    if (!turn) throw new HttpError(404, `no turn "${wanted}" in this conversation`)
    return c.json({ conversation: conversationFor(view, r.conversation), turn: viewFor(r.settings, view, await mine.narrowed(turn)) })
  })
}

/**
 * Why a body cannot be kept, in plain words, or nothing when it can: a name or a text of it, at any depth, holds a
 * zero character or half of a character pair. The content of a document (`data`) is passed over: it is kept as plain
 * text, the knowledge store takes zero characters out of it itself, and half of a pair in it does no harm there.
 */
function unkept(v: unknown, top = true): string | undefined {
  if (typeof v === 'string') return cannotKeep(v)
  if (Array.isArray(v)) {
    for (const x of v) {
      const why = unkept(x, false)
      if (why) return why
    }
  } else if (v && typeof v === 'object') {
    for (const [name, x] of Object.entries(v)) {
      const why = cannotKeep(name) ?? (top && name === 'data' ? undefined : unkept(x, false))
      if (why) return why
    }
  }
  return undefined
}

/** A step of a run that is still going has no detail yet: the whole step is in the turn of the `answer` event. */
function withoutEmptyDetail(step: StepView): StepView {
  if (step.detail === '') delete step.detail
  return step
}
