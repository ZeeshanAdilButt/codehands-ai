import { CUTS, wayNames, type Chunking, type Cut, type Search, type Settings, type Way } from './knowledge'

/** The test bench: the saved questions under two settings side by side. Shapes as the API gives them, and the words for them. */
export interface BenchSide {
  chunk: Chunking; search: Search
  passages: number; answerable: number; unanswerable: number; right: number
  recall: number | null; mrr: number | null; ndcg: number | null; nothing: number; silent: number | null
  ms: { average: number; slowest: number }
  modelCalls: number; modelFailed: number; modelTokens: number; costUsd: number; embeddedTokens: number
  warnings: string[]
}
export interface BenchPlace { rank: number | null; passages: number }
export interface BenchQuestion { id: number; question: string; answerable: boolean; a: BenchPlace; b: BenchPlace; better: 'a' | 'b' | 'same' }
export interface BenchRun { id: number | null; at: string; by: string; a: BenchSide; b: BenchSide; questions: BenchQuestion[]; better: { a: number; b: number; same: number } }

/** One side as a person sets it. `least` is typed as a percentage, and empty means that the level decides. */
export interface SideForm {
  by: Cut; size: number; overlap: number
  methods: Way[]; take: number; perDocument: number; strictness: Search['strictness']; least: string
  rerank: string; rerankMode: 'sort' | 'pick'
}

/** A lowest match as a person types it: a percentage, or empty for none. */
export const leastText = (least: number | null | undefined) => (typeof least === 'number' ? String(Number((least * 100).toFixed(2))) : '')

/** A side that is set as the collection is now. */
export const sideOf = (s: Settings): SideForm => ({
  by: s.chunk.by, size: s.chunk.size, overlap: s.chunk.overlap,
  methods: [...s.search.methods], take: s.search.take, perDocument: s.search.perDocument, strictness: s.search.strictness,
  least: leastText(s.search.least),
  rerank: s.search.rerank ?? '', rerankMode: s.search.rerankMode ?? 'sort',
})

/** The lowest match that was typed as a share, null for none, or undefined when what was typed is no percentage. */
export function leastOf(typed: string): number | null | undefined {
  if (!typed.trim()) return null
  const n = Number(typed)
  // two places of a percentage, and no long tail such as 0.33299999999999996
  return Number.isFinite(n) && n >= 0 && n <= 100 ? Math.round(n * 100) / 10000 : undefined
}

/** Why a side cannot be run as it is, or nothing. The server checks the same again. */
export function sideWrong(f: SideForm, label: string, o: { embedding: boolean }): string | undefined {
  if (!f.methods.length) return `Side ${label}: choose at least one way to search.`
  if (f.methods.includes('meaning') && !o.embedding) return `Side ${label} asks for search by meaning, and this collection has no embedding model. Choose one in Settings first.`
  // the server checks this for every way of cutting, also the one that shows no size
  if (f.overlap > f.size / 2) return `Side ${label}: a passage can repeat at most half of its size.`
  if (leastOf(f.least) === undefined) return `Side ${label}: the lowest match is a percentage from 0 to 100, or empty.`
  return undefined
}

/**
 * What a side sends: only what it sets other than the collection does, as the bench asks for it. The lowest match, the
 * sorting model and what it does are always sent, because leaving one out would take the collection's own.
 */
export function sideBody(f: SideForm, now: Settings): { chunk?: Partial<Chunking>; search: Partial<Search> } {
  const chunk: Partial<Chunking> = {}
  if (f.by !== now.chunk.by) chunk.by = f.by
  if (f.size !== now.chunk.size) chunk.size = f.size
  if (f.overlap !== now.chunk.overlap) chunk.overlap = f.overlap
  const search: Partial<Search> = { least: leastOf(f.least) ?? null, rerankMode: f.rerankMode, rerank: f.rerank || null }
  if (f.methods.join() !== now.search.methods.join()) search.methods = f.methods
  if (f.take !== now.search.take) search.take = f.take
  if (f.perDocument !== now.search.perDocument) search.perDocument = f.perDocument
  if (f.strictness !== now.search.strictness) search.strictness = f.strictness
  return { ...(Object.keys(chunk).length ? { chunk } : {}), search }
}

/** Which models a run of the two sides would ask, so that a person can say yes before money is spent. */
export function asks(sides: SideForm[]): { sorting: string[]; meaning: boolean } {
  return { sorting: [...new Set(sides.map((s) => s.rerank).filter(Boolean))], meaning: sides.some((s) => s.methods.includes('meaning')) }
}

/** A complete side, as the server ran it, in one line. */
export function sideName(s: Pick<BenchSide, 'chunk' | 'search'>): string {
  const cut = s.chunk.by === 'document' ? CUTS.document[0].toLowerCase() : `${CUTS[s.chunk.by][0].toLowerCase()}, up to ${s.chunk.size.toLocaleString('en-US')} characters`
  const found = typeof s.search.least === 'number' ? `a match of ${Math.round(s.search.least * 100)}% or more` : ({ loose: 'fits a little', normal: 'fits well', strict: 'fits very well' } as const)[s.search.strictness]
  const sorted = s.search.rerank ? `, ${s.search.rerankMode === 'pick' ? 'picked' : 'sorted again'} by ${s.search.rerank}` : ''
  return `Cut ${cut}. Searched by ${wayNames(s.search.methods).toLowerCase()}${sorted}. At most ${s.search.take} ${s.search.take === 1 ? 'passage' : 'passages'}, ${s.search.perDocument} from one document, ${found}.`
}

const share = (n: number | null) => (n === null ? '-' : `${Math.round(n * 100)}%`)
const whole = (n: number) => n.toLocaleString('en-US')
const money = (n: number) => (n === 0 ? '$0' : n < 1 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`)
const ms = (n: number) => (n < 10 ? `${n.toFixed(1)} ms` : `${whole(Math.round(n))} ms`)

/** The numbers of one run as rows: what was measured, what it says, and the value of each side as the server gave it. */
export function numberRows(r: Pick<BenchRun, 'a' | 'b'>): { label: string; says: string; a: string; b: string }[] {
  const row = (label: string, says: string, of: (s: BenchSide) => string) => ({ label, says, a: of(r.a), b: of(r.b) })
  const n = r.a.answerable + r.a.unanswerable
  return [
    row('Right', `Of ${n} ${n === 1 ? 'question' : 'questions'}: answered from the right document, or with nothing where no document answers.`, (s) => `${s.right} of ${s.answerable + s.unanswerable}`),
    row('Found', 'Recall: the share of the right sources among the passages handed over. Over the questions with an answer.', (s) => share(s.recall)),
    row('Order', 'nDCG: 100% when the passages with the most of the answer come first. Over the questions with an answer.', (s) => share(s.ndcg)),
    row('First right passage', 'MRR: 1 divided by the place of the first right passage, on average. 1.00 means always first.', (s) => (s.mrr === null ? '-' : s.mrr.toFixed(2))),
    row('Silent when it should be', 'Of the questions that no document answers, the share that got nothing.', (s) => share(s.silent)),
    row('Answered with nothing', 'Of all questions, the share that got no passage at all.', (s) => share(s.nothing)),
    row('Passages', 'How many passages this way of cutting makes of the documents that are on.', (s) => whole(s.passages)),
    row('Time for a question', 'On average and for the slowest one, measured on the server during this run.', (s) => `${ms(s.ms.average)}, slowest ${ms(s.ms.slowest)}`),
    row('Model calls', 'Calls of the model that sorts, and how many of them gave no usable answer.', (s) => (s.modelCalls ? `${whole(s.modelCalls)}${s.modelFailed ? `, ${whole(s.modelFailed)} failed` : ''}, ${whole(s.modelTokens)} tokens` : 'None')),
    row('Cost', 'What the calls of the model that sorts cost in this run.', (s) => money(s.costUsd)),
    row('Embedded tokens', 'Tokens sent to the embedding model for this side: the questions, and passages that had no vector.', (s) => whole(s.embeddedTokens)),
  ]
}

const place = (n: number) => `${n}${n % 100 > 10 && n % 100 < 14 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`
/** Where one side put the right passage for a question, or what it did with a question that no document answers. */
export function placeWords(p: BenchPlace, answerable: boolean): string {
  if (!answerable) return p.passages ? `Gave ${p.passages} ${p.passages === 1 ? 'passage' : 'passages'}, and no document answers` : 'Gave nothing, which is right'
  return p.rank ? `Right passage ${place(p.rank)}` : p.passages ? 'Right passage not handed over' : 'Gave nothing'
}
export const BETTER: Record<BenchQuestion['better'], string> = { a: 'Side A', b: 'Side B', same: 'The same' }

/** With fewer questions than this a difference is easily chance. */
const ENOUGH = 20
/** What the run says, in sentences, from the counts the server gave. */
export function benchVerdict(r: Pick<BenchRun, 'better' | 'questions'>): string[] {
  const n = r.questions.length
  const q = (k: number) => `${k} ${k === 1 ? 'question' : 'questions'}`
  const { a, b, same } = r.better
  const say = [a === b ? (a ? `Each side did better for ${q(a)}, and ${same} came out the same.` : `Both sides came out the same for all ${q(n)}.`) : `Side ${a > b ? 'A' : 'B'} did better for ${q(Math.max(a, b))}, side ${a > b ? 'B' : 'A'} for ${Math.min(a, b)}, and ${same} came out the same.`]
  if (n < ENOUGH) say.push(`${n === 1 ? 'One question is' : `${n} questions are`} few, so take this as a hint. From about ${ENOUGH} real questions the numbers begin to tell something.`)
  return say
}
