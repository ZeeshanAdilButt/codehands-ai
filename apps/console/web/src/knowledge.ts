/** What the knowledge screens share: what the API gives, the words for it, and what a model would cost. */
export type Cut = 'headings' | 'paragraphs' | 'sentences' | 'size' | 'document'
export type Way = 'keyword' | 'fuzzy' | 'meaning' | 'exact' | 'terms'
export interface Chunking { by: Cut; size: number; overlap: number }
export interface Search {
  methods: Way[]; take: number; candidates: number; perDocument: number; strictness: 'loose' | 'normal' | 'strict'; rerank: string | null
  /** The lowest match that counts, from 0 to 1. Not there on settings saved before it existed; null takes it away. */
  least?: number | null
  /** What the model that sorts does. Not there means `sort`. */
  rerankMode?: 'sort' | 'pick'
}
export interface Settings {
  chunk: Chunking
  search: Search
  embedding: { provider: 'openai' | 'compatible'; model: string } | null
  context: string | null
}
export interface Access { workflows: string[] | null; readers: 'everyone' | 'builders' }
export type Details = Record<string, string>
export interface Base {
  name: string; title: string; settings: Settings; documents: number; passages: number; withoutVector: number; withoutContext: number; embeddedTokens: number; updatedAt: string
  /** The customer it belongs to, or null when it is the client's own. */
  customer: string | null; access: Access; details: Details
  /** Whether the routes for other products may reach it. */
  api: boolean
}
export type DocState = 'ready' | 'off' | 'empty' | 'needs-vectors' | 'needs-context'
export interface Doc {
  id: string; title: string; filename: string | null; tags: string[]; enabled: boolean; characters: number; passages: number; withoutVector: number; warnings: string[]; updatedAt: string
  withoutContext: number; version: number; details: Details; sha256: string; status: DocState; addedBy: string | null
}
export interface Work { calls: number; tokensIn: number; tokensOut: number }
export interface Full extends Base { documentList: Doc[]; contextWork: Work; usedBy: { workflow: string; label: string }[]; embeddings: { ready: { openai: boolean; compatible: boolean }; openai: { model: string; usdPerMTok: number }[] } }

export const WAYS: Way[] = ['keyword', 'fuzzy', 'meaning', 'exact', 'terms']
export const WAY: Record<string, string> = { keyword: 'Words', fuzzy: 'Words with typing mistakes', meaning: 'Meaning', exact: 'Exact wording', terms: 'Share of words' }
export const CUTS: Record<Cut, [string, string]> = {
  headings: ['By heading', 'A passage never crosses a heading and keeps the headings above it. Best for policies, manuals and help articles.'],
  paragraphs: ['By paragraph', 'Whole paragraphs, put together up to the size. Best for text without headings.'],
  sentences: ['By sentence', 'Whole sentences, put together up to the size. Best for long running text.'],
  size: ['By size only', 'Cut at the size, between two words. For text without any structure.'],
  document: ['Not at all', 'One passage for each document. Best for short questions and answers.'],
}
export const wayNames = (m: Way[]) => m.map((x, i) => (i ? WAY[x]!.toLowerCase() : WAY[x])).join(' + ')
export const at = (base: string, rest = '') => `/v1/knowledge/${encodeURIComponent(base)}${rest}`

/** The state of a document as the server worked it out: a word for the list, and a sentence for its page. */
export const STATE: Record<DocState, [string, string]> = {
  ready: ['Ready', 'It is searched in every way this collection uses.'],
  off: ['Off', 'It is kept, and no search finds it.'],
  empty: ['Empty', 'No passage could be made of it, so no search finds it.'],
  'needs-context': ['Waits for lines of context', 'Some of its passages have no line of context yet.'],
  'needs-vectors': ['Waits for search by meaning', 'Some of its passages have no vector yet, so search by meaning does not find them.'],
}

/** One content a document has or had, as the list of versions gives it. */
export interface DocVersion { version: number; current: boolean; title: string; filename: string | null; characters: number; sha256: string; addedBy: string | null; addedAt: string }
/** What indexing again answers. `left` above 0: the time of one call was up, or a model could not be asked (see `warnings`). */
export interface Reindexed {
  documents: number; passages: number; changed: number
  context: { done: number; empty: number; left: number; tokens: number; costUsd: number } | null
  vectors: { done: number; left: number; tokens: number } | null
  warnings: string[]
}
const things = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
/** Passages that still wait after a call, and how many lines and vectors that call made. */
export const reindexLeft = (r: Reindexed) => ({ left: (r.context?.left ?? 0) + (r.vectors?.left ?? 0), made: (r.context?.done ?? 0) + (r.vectors?.done ?? 0) })
/**
 * What indexing again did, in a sentence. One call cuts everything again and then has lines and vectors made for a
 * limited time. `left` is what still waits after it, or after the screen went on preparing the rest without cutting again.
 */
export function reindexWords(r: Reindexed, left: number = reindexLeft(r).left): string {
  const cut = `${things(r.documents, 'document')} cut again into ${things(r.passages, 'passage')}, ${r.changed ? `${things(r.changed, 'passage')} new or changed` : 'all of them as before'}.`
  return left ? `${cut} ${things(left, 'passage')} still ${left === 1 ? 'waits' : 'wait'} for a line of context or a vector.` : cut
}

/**
 * The settings as they are compared and sent: the lowest match is a number or null, and what the sorting model does is
 * always said. Settings saved before these two existed have neither, and a form that shows their defaults is not a change.
 * A save lays what it sends over what is stored, so leaving one out would keep the old value: both are always sent.
 */
export function tidySettings(s: Settings): Settings {
  return { ...s, search: { ...s.search, least: typeof s.search.least === 'number' ? s.search.least : null, rerankMode: s.search.rerankMode ?? 'sort' } }
}

/** Whose a collection is and who may reach it, as its form holds it. */
export interface Ownership { customer: string | null; access: Access; details: Details; api: boolean }
/** What a save of that form sends: only the parts that differ, each of them whole, as the server takes them. */
export function changedOwnership(was: Ownership, now: Ownership): Partial<Ownership> {
  const differs = (k: keyof Ownership) => JSON.stringify(was[k]) !== JSON.stringify(now[k])
  return { ...(differs('customer') ? { customer: now.customer } : {}), ...(differs('access') ? { access: now.access } : {}), ...(differs('details') ? { details: now.details } : {}), ...(differs('api') ? { api: now.api } : {}) }
}

const MOST_DETAILS = 30
/** Details as a person edits them: one on each line, the name before the first colon. */
export const detailsText = (d: Details) => Object.entries(d).map(([k, v]) => `${k}: ${v}`).join('\n')
/** Reads such lines. A line without a name or without a text is said, not dropped in silence. */
export function detailsFrom(text: string): { details: Details; wrong?: string } {
  const details: Details = {}
  for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const i = line.indexOf(':')
    const [name, value] = i < 0 ? ['', ''] : [line.slice(0, i).trim(), line.slice(i + 1).trim()]
    if (!name || !value) return { details, wrong: `"${line.length > 40 ? `${line.slice(0, 40)}...` : line}" needs a name, a colon and a text, such as owner: the support team.` }
    if (name.length > 60) return { details, wrong: `The name "${name.slice(0, 20)}..." is longer than 60 characters.` }
    if (value.length > 2000) return { details, wrong: `The text of "${name}" is longer than 2,000 characters.` }
    if (name in details) return { details, wrong: `"${name}" is there twice.` }
    details[name] = value
  }
  return Object.keys(details).length > MOST_DETAILS ? { details, wrong: `At most ${MOST_DETAILS} details.` } : { details }
}

/** A model that reads this many passages at most, see `SORT_MOST` in the store. */
const READ = 30
/** About what sorting again takes for some questions, at most: four characters a token. */
export function sortWork(docs: Pick<Doc, 'enabled' | 'characters' | 'passages'>[], questions = 1): Work {
  const on = docs.filter((d) => d.enabled)
  const passages = on.reduce((n, d) => n + d.passages, 0)
  const characters = on.reduce((n, d) => n + d.characters, 0)
  const read = Math.min(READ, passages)
  return { calls: questions, tokensIn: Math.round(questions * ((passages ? (read * characters) / passages : 0) / 4 + read * 15 + 300)), tokensOut: questions * (read * 8 + 20) }
}
/** What that costs with a model, or undefined when its price is not known here, such as a program on this computer. */
export const costOf = (w: Work, m?: { inputPerMTok: number; outputPerMTok: number }) => (m ? (w.tokensIn * m.inputPerMTok + w.tokensOut * m.outputPerMTok) / 1e6 : undefined)
