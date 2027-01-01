import { z } from 'zod'
import type { ProcessSpec } from './spec.ts'

/**
 * Documents, chat assistants and routes for other products, as the builder decides them. A spec holds the decision
 * (`needs`) and two lists (`knowledge`, `assistants`). This file has their shapes, the checks in code and what goes
 * into `knowledge.yaml` and `assistants.yaml`. Most systems need none of it, and then nothing here is written.
 */

// The values the knowledge store and the assistant settings accept. This package may not import those packages, so the
// lists are written again here; packages/builder/test/documents-chat.test.ts holds them against the real ones.
export const CUT_WAYS = ['headings', 'paragraphs', 'sentences', 'size', 'document'] as const
export const SEARCH_WAYS = ['keyword', 'fuzzy', 'meaning', 'exact', 'terms'] as const
export const STRICT_LEVELS = ['loose', 'normal', 'strict'] as const
export const RERANK_WAYS = ['sort', 'pick'] as const
export const CUSTOMER_SEES = ['none', 'titles', 'quotes'] as const
export const ADMIN_SEES = ['none', 'full'] as const
/** What a collection is cut with when the spec says nothing (the defaults of the knowledge store). */
export const DEFAULT_CUT = { size: 1200, overlap: 150 } as const

/** A setting a patch sends as null is taken away again, so every value may be null on the way in. */
const opt = <T extends z.ZodTypeAny>(s: T) => s.nullable().optional()

export const ChunkSpecSchema = z.strictObject({
  by: opt(z.enum(CUT_WAYS)),
  size: opt(z.number().int().min(100).max(8000)),
  overlap: opt(z.number().int().min(0).max(2000)),
})
export const SearchSpecSchema = z.strictObject({
  methods: opt(z.array(z.enum(SEARCH_WAYS)).min(1)),
  take: opt(z.number().int().min(1).max(20)),
  candidates: opt(z.number().int().min(1).max(200)),
  perDocument: opt(z.number().int().min(1).max(20)),
  strictness: opt(z.enum(STRICT_LEVELS)),
  least: opt(z.number().min(0).max(1)),
  rerank: opt(z.string().trim().min(1).max(200)),
  rerankMode: opt(z.enum(RERANK_WAYS)),
})

export const KnowledgeSpecSchema = z.object({
  name: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'the name of a collection is lower case words joined by dashes').max(60),
  title: z.string().optional(),
  /** Which documents go in. */
  holds: z.string().optional(),
  why: z.string().optional(),
  /** Who the documents were written for. Only documents for customers may be shown to a customer as a source. */
  audience: z.enum(['customers', 'staff']).optional(),
  chunk: ChunkSpecSchema.optional(),
  search: SearchSpecSchema.optional(),
  settingsWhy: z.string().optional(),
  /** Each customer has a collection of their own, read only in that customer's conversations. */
  perCustomer: z.boolean().optional(),
  /** The routes for other products may reach it. */
  api: z.boolean().optional(),
  /** Which product, site or app calls in. Needed when `api` is on, as for an assistant. */
  apiWhy: z.string().optional(),
})
export type KnowledgeSpec = z.infer<typeof KnowledgeSpecSchema>

export const AssistantSpecSchema = z.object({
  name: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'the name of an assistant is lower case words joined by dashes').max(40),
  title: z.string().optional(),
  why: z.string().optional(),
  /** What it is for and how it speaks. */
  instructions: z.string().optional(),
  knowledge: z.array(z.string()).optional(),
  customerKnowledge: z.boolean().optional(),
  tables: z.array(z.string()).optional(),
  tools: z.array(z.string()).optional(),
  grounded: z.boolean().optional(),
  nothingFound: z.string().optional(),
  show: z.strictObject({ customer: opt(z.enum(CUSTOMER_SEES)), admin: opt(z.enum(ADMIN_SEES)) }).optional(),
  showWhy: z.string().optional(),
  handover: z.strictObject({
    whenAsked: opt(z.boolean()),
    afterMisses: opt(z.number().int().min(0).max(20)),
    topics: opt(z.array(z.string())),
    to: opt(z.string()),
    message: opt(z.string()),
  }).optional(),
  api: z.boolean().optional(),
  apiWhy: z.string().optional(),
})
export type AssistantSpec = z.infer<typeof AssistantSpecSchema>

export const NeedsSchema = z.object({ documents: z.boolean(), assistant: z.boolean(), api: z.boolean(), why: z.string() })
export type Needs = z.infer<typeof NeedsSchema>

/** A part with its null values taken out. */
export const withoutNulls = <T extends Record<string, unknown>>(o: T | undefined | null): Partial<T> =>
  Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== null && v !== undefined)) as Partial<T>

const yesNo = (b: boolean) => (b ? 'yes' : 'no')
const said = (s: string | undefined) => !!s && s.trim().length >= 3

/** The decision in a few words, for a list of changes. */
export const needsText = (n: Needs): string => `documents ${yesNo(n.documents)}, chat assistant ${yesNo(n.assistant)}, routes for other products ${yesNo(n.api)}`

/** The decision and its reason as the builder says it to the owner, who may correct it. */
export function needsSentence(n: Needs): string {
  const parts = [n.documents ? 'a collection of documents to answer from' : 'no collection of documents', n.assistant ? 'a chat assistant' : 'no chat assistant', n.api ? 'routes that another product can call' : 'no routes for other products']
  const why = n.why.trim()
  return `My decision: this system needs ${parts[0]}, ${parts[1]} and ${parts[2]}. ${why}${/[.!?]$/.test(why) ? '' : '.'} Tell me if that is not right.`
}

/** Whether a spec asks for a collection of documents or an assistant. */
export const needsSomething = (s: Pick<ProcessSpec, 'knowledge' | 'assistants'>) => !!s.knowledge?.length || !!s.assistants?.length

export const CHAT_TRIGGER = 'triggers/chat'
/** The library box that looks passages up in one collection, named in its `config.base`. */
export const SEARCH_BOX = 'code/search-knowledge'
/** The library box that answers one turn of a conversation. */
export const ASSISTANT_BOX = 'agents/assistant'
/**
 * The only names the `tools` of an assistant may hold when the builder writes it: the tools an assistant has anyway,
 * for its collections and for its tables. Both only read. Every other tool is a person's to hand out, under Assistants.
 */
export const ASSISTANT_TOOLS = ['search-knowledge', 'table-find'] as const

/**
 * The workflow of the folder is one turn of a conversation: it starts with the chat trigger. The trigger says so by
 * the component it names, and by its kind where it names none, which is how the workflow is generated. A system that
 * started from a ready-made chat has the kind "api" and `use: triggers/chat`, and is a chat all the same.
 */
export const isChat = (s: Pick<ProcessSpec, 'trigger'>) => (s.trigger?.use ? s.trigger.use === CHAT_TRIGGER : s.trigger?.kind === 'chat')

/**
 * What is wrong with the decision and the two lists, one plain sentence each, written for the model that sent them.
 * Nothing here asks for a decision: a spec without `needs` and without the lists has no problem.
 */
export function needsProblems(spec: ProcessSpec): string[] {
  const out: string[] = []
  const knowledge = spec.knowledge ?? []
  const assistants = spec.assistants ?? []
  const byName = new Map(knowledge.map((k) => [k.name, k]))
  const apiOn = [...knowledge.filter((k) => k.api).map((k) => `the collection "${k.name}"`), ...assistants.filter((a) => a.api).map((a) => `the assistant "${a.name}"`)]

  const n = spec.needs
  if (!n && (knowledge.length || assistants.length)) out.push('The spec has a collection of documents or an assistant and no decision. Send "needs" with documents, assistant, api and why in the same patch.')
  if (n) {
    if (!said(n.why)) out.push('needs.why is empty. Say in one or two plain sentences why the system needs this, or why it needs none of it.')
    if (n.documents !== knowledge.length > 0) out.push(n.documents ? 'needs.documents is true and "knowledge" has no collection. Add the collection, or set needs.documents to false.' : `needs.documents is false and "knowledge" has ${knowledge.length === 1 ? 'a collection' : 'collections'} (${knowledge.map((k) => k.name).join(', ')}). Set needs.documents to true, or remove ${knowledge.length === 1 ? 'it' : 'them'} with "remove": true.`)
    if (n.assistant !== assistants.length > 0) out.push(n.assistant ? 'needs.assistant is true and "assistants" is empty. Add the assistant, or set needs.assistant to false.' : `needs.assistant is false and "assistants" has ${assistants.map((a) => a.name).join(', ')}. Set needs.assistant to true, or remove ${assistants.length === 1 ? 'it' : 'them'} with "remove": true.`)
    if (n.api !== apiOn.length > 0) out.push(n.api ? 'needs.api is true and nothing has "api": true. Turn it on for the collection or assistant that another product calls, or set needs.api to false.' : `needs.api is false and ${apiOn.join(' and ')} ${apiOn.length === 1 ? 'has' : 'have'} "api": true. needs.api is true exactly when something has api on.`)
    // The decision is also held against the boxes: a workflow that searches a collection needs that collection, whatever
    // "needs" says. Only a collection of the spec is made when the folder is set up, so a box on another name finds nothing to search.
    for (const s of spec.steps.filter((x) => x.use === SEARCH_BOX)) {
      const base = s.config?.base
      const has = knowledge.length ? ` (it has ${knowledge.map((k) => k.name).join(', ')})` : ''
      if (typeof base !== 'string' || !base) out.push(`The box "${s.id}" uses ${SEARCH_BOX} and names no collection. Set its config.base to the name of a collection under "knowledge"${has}.`)
      else if (!byName.has(base)) out.push(`The box "${s.id}" searches the collection "${base}", and the spec has no collection of that name${has}. A workflow that searches documents needs them: add the collection under "knowledge" and set needs.documents to true, or take the box out.`)
      else if (byName.get(base)!.perCustomer) out.push(`The box "${s.id}" searches the collection "${base}", which each customer has for themselves, so no collection of that name is made. Point the box at a collection without "perCustomer".`)
    }
  }

  for (const k of knowledge) {
    const what = `The collection "${k.name}"`
    if (!said(k.why)) out.push(`${what} has no "why". Say what rests on these documents.`)
    const chunk = withoutNulls(k.chunk)
    const search = withoutNulls(k.search)
    if ((Object.keys(chunk).length || Object.keys(search).length) && !said(k.settingsWhy)) out.push(`${what} has settings and no "settingsWhy". Say why its documents are cut and searched this way.`)
    const size = chunk.size ?? DEFAULT_CUT.size
    const overlap = chunk.overlap ?? DEFAULT_CUT.overlap
    if (overlap > size / 2) out.push(`${what}: chunk.overlap (${overlap}) is more than half of chunk.size (${size}). A passage may repeat at most half of its size.`)
    if (k.api && !said(k.apiWhy)) out.push(`${what} has "api": true and no "apiWhy". Name the product, site or app that reads it, or turn api off.`)
  }

  for (const a of assistants) {
    const what = `The assistant "${a.name}"`
    if (!said(a.why)) out.push(`${what} has no "why". Say who asks it and what for.`)
    const named = a.knowledge ?? []
    const unknown = named.filter((x) => !byName.has(x))
    if (unknown.length) out.push(`${what} names ${unknown.map((x) => `"${x}"`).join(', ')} under "knowledge", and the spec has no collection of that name${knowledge.length ? ` (it has ${knowledge.map((k) => k.name).join(', ')})` : ''}. Add the collection under "knowledge", or take the name out.`)
    const own = named.some((x) => byName.get(x)?.perCustomer)
    if (a.customerKnowledge && !own && !knowledge.some((k) => k.perCustomer)) out.push(`${what} has customerKnowledge on and the spec has no collection with "perCustomer": true. Add that collection, or turn customerKnowledge off.`)
    // A tool is not something to read, and the builder hands out none: the tools that search the collections and find
    // rows in the tables come with those. Any other name would be passed on to the assistant box as it is, and the
    // platform has tools that change rows.
    const tools = (a.tools ?? []).filter((t) => !(ASSISTANT_TOOLS as readonly string[]).includes(t))
    if (tools.length) out.push(`${what} names ${tools.map((t) => `"${t}"`).join(', ')} under "tools". The builder gives an assistant no tool of its own: it searches its collections and finds rows in its tables, and the tools for those come with them. Take ${tools.length === 1 ? 'it' : 'them'} out of "tools" and leave the list empty. A person can give an assistant another tool under Assistants.`)
    if (!named.length && !a.customerKnowledge && !a.tables?.length) out.push(`${what} may read nothing: give it a collection under "knowledge" or a table under "tables".`)
    if (!a.show?.customer || !a.show?.admin) out.push(`${what} does not say what each audience sees. Send "show" with customer (none, titles or quotes) and admin (full or none).`)
    else {
      if (!said(a.showWhy)) out.push(`${what} has no "showWhy". Say why customers see ${a.show.customer === 'none' ? 'no sources' : a.show.customer}.`)
      // a customer's own collection is the customer's to see; only the shared ones have to be written for customers
      const staff = named.filter((x) => byName.has(x) && !byName.get(x)!.perCustomer && byName.get(x)!.audience !== 'customers')
      if (a.show.customer !== 'none' && staff.length) out.push(`${what} shows customers ${a.show.customer}, and ${staff.map((x) => `"${x}"`).join(', ')} ${staff.length === 1 ? 'is' : 'are'} not marked as written for customers. Set show.customer to "none", or set "audience": "customers" on the collection when its documents are meant for customers.`)
    }
    if (a.api && !said(a.apiWhy)) out.push(`${what} has "api": true and no "apiWhy". Name the product, site or app that calls it, or turn api off.`)
  }

  // A system that started from a ready-made chat has the chat trigger and no decision yet: its assistant comes with the
  // ready-made system. Once there is a decision, the chat has to have its assistant here, whatever the kind is called.
  const byKind = spec.trigger?.kind === 'chat'
  if (isChat(spec) && !assistants.length && (byKind || n)) out.push(`The trigger ${byKind ? 'kind is "chat"' : `uses "${CHAT_TRIGGER}"`} and the spec has no assistant. A chat trigger goes with an assistant: add it under "assistants" in the same patch, or use another trigger.`)

  // The assistant box answers one turn with the settings of its assistant, which only the chat trigger hands it.
  // Anywhere else it would answer with the default settings, and those show customers the titles of the sources.
  const boxes = spec.steps.filter((s) => s.use === ASSISTANT_BOX).map((s) => `"${s.id}"`)
  const box = `The box ${boxes.join(', ')} uses ${ASSISTANT_BOX}`
  if (boxes.length && !isChat(spec)) out.push(`${box}, and the trigger is not the chat. That box answers one turn of a conversation with the settings the chat trigger hands it, and nowhere else. Take the box out (a process that reads documents uses ${SEARCH_BOX}), or make the workflow the chat itself with the trigger kind "chat" and its assistant under "assistants".`)
  else if (boxes.length && n && !assistants.length) out.push(`${box}, and the spec has no assistant whose settings it would answer with. Add the assistant under "assistants" and set needs.assistant to true, or take the box out.`)
  // A person who takes a conversation over is given the cut reply. The whole reply holds the passages and every step,
  // and everybody who may read reviews would read them.
  const answerIds = new Set(spec.steps.filter((x) => x.use === ASSISTANT_BOX).map((x) => x.id))
  for (const st of spec.steps) {
    if (st.kind !== 'review') continue
    const whole = Object.entries((st.inputs ?? {}) as Record<string, unknown>).filter(([, v]) => typeof v === 'string' && /^\$\.nodes\.[^.]+$/.test(v) && answerIds.has(v.slice('$.nodes.'.length)))
    for (const [k, v] of whole) out.push(`The review "${st.id}" is given the whole reply of the assistant in "${k}" (${v}). That holds the passages that were found and every step. Give it ${v}.forPerson: the question, what the customer was told, the titles of the sources and why a person takes over.`)
  }
  if (isChat(spec) && assistants.length && !boxes.length) out.push(`The trigger is the chat and no box uses ${ASSISTANT_BOX}, so nothing would answer a message. Add a box with "use": "${ASSISTANT_BOX}" right after the trigger, or use another trigger: the assistant then gets a workflow of its own.`)
  return out
}

/** What the builder is told about the workspace, so it knows what is there. */
export interface WorkspaceFacts {
  /** The client's own tables the workspace has. An assistant that names another one waits for it. Left out: not known. */
  tables?: string[]
  /** Whether a model that turns text into vectors can be used, which search by meaning needs. */
  embedding?: boolean
  /**
   * The names of collections the workspace has already that this system did not make: a person made them, or another
   * system did. A collection of the spec under one of these names is not made, the one that is there stays, and no
   * assistant is put on it until a person has confirmed it. Left out: not known.
   */
  collections?: string[]
}

/**
 * The collections of the spec whose name is taken in the workspace, one plain sentence each, written for the owner.
 * Whether the builder means that very collection cannot be known here, so nothing is refused and the owner is told.
 */
export function collectionsTaken(spec: ProcessSpec, facts: WorkspaceFacts = {}): string[] {
  const taken = new Set(facts.collections ?? [])
  return (spec.knowledge ?? []).filter((k) => !k.perCustomer && taken.has(k.name)).map((k) => `This workspace already has a collection with the name "${k.name}", which this system did not make. Deploy leaves it as it is and puts no assistant on it until a person has confirmed that it is the one meant. If your documents are others, tell me and I give the collection another name.`)
}

/**
 * The tables the assistants name that the workspace does not have yet, one plain sentence per assistant, written for
 * the owner. Such a table is no mistake: the builder makes no tables, a new workspace has none, and the setup waits
 * with the assistant until the table is there. So the name stays in the spec and the owner is told. Nothing when the
 * tables of the workspace are not known.
 */
export function tablesToMake(spec: ProcessSpec, facts: WorkspaceFacts = {}): string[] {
  if (!facts.tables) return []
  const tables = new Set(facts.tables)
  return (spec.assistants ?? []).flatMap((a) => {
    const missing = (a.tables ?? []).filter((t) => !tables.has(t))
    if (!missing.length) return []
    const one = missing.length === 1
    return [`The assistant "${a.name}" reads the table${one ? '' : 's'} ${missing.map((t) => `"${t}"`).join(', ')}, which this workspace does not have yet (${tables.size ? `it has ${[...tables].join(', ')}` : 'it has no table yet'}). Make ${one ? 'that table' : 'those tables'} first: Deploy makes the assistant only once ${one ? 'it is' : 'they are'} there.`]
  })
}

/** What the workspace does not have that the lists ask for and that the model has to change. Unknown counts as not there. */
export function workspaceProblems(spec: ProcessSpec, facts: WorkspaceFacts = {}): string[] {
  const out: string[] = []
  for (const k of spec.knowledge ?? []) {
    if (!k.search?.methods?.includes('meaning')) continue
    if (!facts.embedding) out.push(`The collection "${k.name}" asks for search by meaning, and the workspace has no embedding model. Take "meaning" out of search.methods and say in settingsWhy that it can be added when the owner has chosen one.`)
    else if (!/embedding|meaning/i.test(k.settingsWhy ?? '')) out.push(`The collection "${k.name}" searches by meaning, and its settingsWhy does not say so. Say that the workspace has an embedding model and why the questions need it.`)
  }
  return out
}

// ---- questions the builder may not put to the owner ----

/** Words for a chat, and words for a collection of documents. */
const A_CHAT = /\bchat ?bots?\b|\b(chat|ai|virtual) assistants?\b|\bchat (with|to) (an?|the|your|our) (\w+ )?(assistant|bot)\b|\bassistants? (that|which|who|whom) [\w ]{0,40}\bchat\b|\bchat (window|widget)\b|\blive chat\b/i
const SOME_DOCUMENTS = /\bknowledge ?bases?\b|\b(collection|library|libraries|repository|repositories|archive)s? of (your |the |our |all |these |those )?(\w+ )?(documents|texts|articles|files)\b|\bdocument (collection|library|libraries|repository|repositories)s?\b/i
/** Words that ask whether the owner wants something, as against asking about something they have. */
const DO_YOU_WANT = /\bwould you\b.{0,40}\b(like|want|prefer|need|wish)\b|\bdo you\b.{0,20}\b(want|need|wish)\b|\bwould\b.{0,80}\b(help|be useful|be of use|make sense)\b|\bshould\b.{0,80}\b(be able to|have|get|offer|add|build|set up|make)\b|\b(shall|can|could|may) (we|i)\b.{0,20}\b(add|build|set up|make|give|offer)\b|\b(how|what) about\b|\binterested in\b|\bwant (me|us) to\b|\bwhether you (want|need|would like)\b/i

export type DecisionAsked = 'assistant' | 'documents'

/**
 * Which of the builder's own decisions a sentence asks the owner to make: whether they want a chat, or a collection
 * of documents. It goes by the words, so the same question in other words gets through; the prompt is what tells the
 * model not to ask. A sentence that only speaks of a chat the owner already has ("Which system keeps the transcripts
 * of your chatbot?") asks for neither.
 */
export function decisionsAsked(sentence: string): DecisionAsked[] {
  if (!DO_YOU_WANT.test(sentence)) return []
  return [...(A_CHAT.test(sentence) ? ['assistant' as const] : []), ...(SOME_DOCUMENTS.test(sentence) ? ['documents' as const] : [])]
}

const sentencesOf = (text: string) => text.split(/((?<=[.!?])\s+)/)

/**
 * A question that asks the owner whether they want a chat or a collection of documents. The builder decides that
 * itself, so the question is dropped, each half by its own decision: one about a chat unless the builder decided
 * that an assistant is needed, one about documents unless it decided that documents are needed.
 */
export const asksTheDecision = (question: string, needs?: Pick<Needs, 'assistant' | 'documents'>) =>
  sentencesOf(question).some((s) => decisionsAsked(s).some((d) => !needs?.[d]))

/** The builder's message without the questions of that kind. Only a sentence that ends as a question is taken out. */
export function withoutDecisionQuestions(say: string, needs?: Pick<Needs, 'assistant' | 'documents'>): string {
  const parts = sentencesOf(say)
  const kept: string[] = []
  for (let i = 0; i < parts.length; i += 2) {
    const sentence = parts[i]!
    if (/\?\s*$/.test(sentence) && asksTheDecision(sentence, needs)) continue
    kept.push(sentence, parts[i + 1] ?? '')
  }
  return kept.join('').trim()
}

// ---- knowledge.yaml and assistants.yaml: the entries, in the shapes blueprint.yaml has ----

export const KNOWLEDGE_FILE = 'knowledge.yaml'
export const ASSISTANTS_FILE = 'assistants.yaml'
export const KNOWLEDGE_NOTE = 'Collections of documents this system answers from. Each is made empty when the workflow is deployed; add the documents under Knowledge. No document is written here.'
export const ASSISTANTS_NOTE = 'Chat assistants of this system. Deploy makes each one whose workflow is live. One that runs the workflow of this folder is not made by the first Deploy, which makes a draft: make the workflow live, then deploy once more.'

/** The entries of `knowledge.yaml`. Search by meaning needs an embedding model the workspace chooses, so it stands beside the settings, not in them. */
export function knowledgeEntries(spec: ProcessSpec): Record<string, unknown>[] {
  return (spec.knowledge ?? []).map((k) => {
    const chunk = withoutNulls(k.chunk)
    const all = withoutNulls(k.search)
    const meaning = !!all.methods?.includes('meaning')
    const methods = all.methods?.filter((m) => m !== 'meaning')
    const search = { ...(methods?.length ? { methods } : {}), ...Object.fromEntries(Object.entries(all).filter(([key]) => key !== 'methods')) }
    const settings = { ...(Object.keys(chunk).length ? { chunk } : {}), ...(Object.keys(search).length ? { search } : {}) }
    return {
      name: k.name,
      title: k.title?.trim() || k.name,
      why: k.why?.trim() ?? '',
      ...(k.holds?.trim() ? { holds: k.holds.trim() } : {}),
      ...(k.audience ? { audience: k.audience } : {}),
      ...(Object.keys(settings).length ? { settings } : {}),
      ...(k.settingsWhy?.trim() ? { settings_why: k.settingsWhy.trim() } : {}),
      ...(meaning ? { search_by_meaning: true } : {}),
      ...(k.perCustomer ? { per_customer: true } : {}),
      api: k.api === true,
      ...(k.api && k.apiWhy?.trim() ? { api_why: k.apiWhy.trim() } : {}),
    }
  })
}

/** The workflow that runs one turn of an assistant: the one of the folder when that is the chat, else the assistant's own. */
export const assistantWorkflowName = (spec: ProcessSpec, assistant: string) => (isChat(spec) ? (spec.name ?? 'new-workflow') : `assistant-${assistant}`)

/** The entries of `assistants.yaml`. A collection that each customer has for themselves is read through `customerKnowledge`, never by name. */
export function assistantEntries(spec: ProcessSpec): Record<string, unknown>[] {
  const own = new Set((spec.knowledge ?? []).filter((k) => k.perCustomer).map((k) => k.name))
  return (spec.assistants ?? []).map((a) => {
    const named = a.knowledge ?? []
    const handover = withoutNulls(a.handover)
    return {
      name: a.name,
      title: a.title?.trim() || a.name,
      why: a.why?.trim() ?? '',
      workflow: assistantWorkflowName(spec, a.name),
      settings: {
        ...(a.instructions?.trim() ? { instructions: a.instructions.trim() } : {}),
        knowledge: named.filter((x) => !own.has(x)),
        ...(a.customerKnowledge || named.some((x) => own.has(x)) ? { customerKnowledge: true } : {}),
        ...(a.tables?.length ? { tables: a.tables } : {}),
        ...(a.tools?.length ? { tools: a.tools } : {}),
        ...(a.grounded === undefined ? {} : { grounded: a.grounded }),
        ...(a.nothingFound?.trim() ? { nothingFound: a.nothingFound.trim() } : {}),
        show: { customer: a.show?.customer ?? 'none', admin: a.show?.admin ?? 'full' },
        ...(Object.keys(handover).length ? { handover } : {}),
        api: a.api === true,
      },
      ...(a.showWhy?.trim() ? { show_why: a.showWhy.trim() } : {}),
      ...(a.apiWhy?.trim() ? { api_why: a.apiWhy.trim() } : {}),
    }
  })
}

/** What an assistant may read, as the README says it. An assistant the builder writes only reads: it has no tool that changes anything. */
function readsText(a: AssistantSpec, own: Set<string>): string {
  const tick = (x: string) => `\`${x}\``
  const named = (a.knowledge ?? []).filter((x) => !own.has(x))
  const parts = [
    ...(named.length ? [`the collection${named.length === 1 ? '' : 's'} ${named.map(tick).join(', ')}`] : []),
    ...(a.customerKnowledge || (a.knowledge ?? []).some((x) => own.has(x)) ? ['the collection of the customer it talks to'] : []),
    ...(a.tables?.length ? [`rows of the table${a.tables.length === 1 ? '' : 's'} ${a.tables.map(tick).join(', ')}`] : []),
  ]
  return parts.length ? ` It reads ${parts.join(', ')}, and changes nothing.` : ''
}

/** The part of the folder's README about documents and chat. Empty for a system that needs neither. */
export function documentsChatReadme(spec: ProcessSpec): string[] {
  if (!needsSomething(spec)) return []
  const own = new Set((spec.knowledge ?? []).filter((k) => k.perCustomer).map((k) => k.name))
  const lines: string[] = ['## Documents and chat']
  if (spec.needs) lines.push(`Decided: ${needsText(spec.needs)}. ${spec.needs.why.trim()}`, '')
  for (const k of spec.knowledge ?? []) {
    lines.push(`- Collection of documents \`${k.name}\` (${k.title?.trim() || k.name}): ${k.why?.trim() ?? ''}${k.holds?.trim() ? ` It holds: ${k.holds.trim()}` : ''}${k.settingsWhy?.trim() ? ` Settings: ${k.settingsWhy.trim()}` : ''}${k.perCustomer ? ' Each customer has one of their own.' : ''}${k.api ? ` Other products may reach it with a key.${k.apiWhy?.trim() ? ` ${k.apiWhy.trim()}` : ''}` : ''}`)
  }
  for (const a of spec.assistants ?? []) {
    lines.push(`- Assistant \`${a.name}\` (${a.title?.trim() || a.name}): ${a.why?.trim() ?? ''} Customers see ${a.show?.customer === 'quotes' ? 'the quoted passages' : a.show?.customer === 'titles' ? 'the titles of the sources' : 'no sources'}.${a.showWhy?.trim() ? ` ${a.showWhy.trim()}` : ''}${a.api ? ` Other products may reach it with a key.${a.apiWhy?.trim() ? ` ${a.apiWhy.trim()}` : ''}` : ''} It runs the workflow \`${assistantWorkflowName(spec, a.name)}\`.${readsText(a, own)}`)
  }
  if (spec.knowledge?.some((k) => !k.perCustomer)) lines.push('', 'Deploy makes each collection empty. Add its documents under Knowledge.')
  if (spec.assistants?.length) lines.push('', isChat(spec)
    ? 'To get the assistant: deploy, make the workflow live, then deploy once more. The first Deploy makes a draft, and an assistant is made only on a workflow that is live.'
    : 'Deploy makes each assistant, on a workflow of its own.')
  if (spec.assistants?.some((a) => a.tables?.length)) lines.push('An assistant that reads a table is made only once the workspace has that table. Deploy says which table it waits for.')
  if (spec.assistants?.length) lines.push('A test run makes no assistant. When `assistants.yaml` changes after an assistant was made, the next Deploy changes that assistant to what the file says and tells what it changed.')
  if (spec.knowledge?.length || spec.assistants?.length) lines.push('Deploy makes only what `spec.json` has, and it removes nothing: a collection or an assistant that is no longer wanted is removed by a person under Knowledge or Assistants. A collection that was in the workspace before under the same name is left as it is, and no assistant is put on it until a person has confirmed it.')
  lines.push('')
  return lines
}
