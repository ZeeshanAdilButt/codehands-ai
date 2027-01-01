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
