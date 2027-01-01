import { flat } from './scores.ts'
import type { SearchMethod, SearchSettings, Strictness } from './types.ts'

const STOP = new Set('a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its me my no not of on or our she so than that the their them then there these they this to us was we were what when where which who why will with would you your please hi hello thanks thank dear regards'.split(' '))
/** Scripts written without spaces: every two characters are a word. */
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u

/**
 * Where `exact` does not ask for the edge of a word: scripts written without spaces, and Korean, which joins small words
 * to the one before.
 */
const JOINED = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}\p{scx=Hangul}]/u
const inWord = (c: string) => /[\p{L}\p{M}\p{N}]/u.test(c) && !JOINED.test(c)

/** Whether what stands from `from` to `to` is there as a whole: not a piece of a longer word or number. */
function whole(text: string, from: number, to: number): boolean {
  const first = String.fromCodePoint(text.codePointAt(from)!)
  const last = [...text.slice(Math.max(from, to - 2), to)].at(-1)!
  const before = [...text.slice(Math.max(0, from - 2), from)].at(-1) ?? ''
  const after = text.codePointAt(to) === undefined ? '' : String.fromCodePoint(text.codePointAt(to)!)
  if ((inWord(first) && inWord(before)) || (inWord(last) && inWord(after))) return false
  // 4.1 is not a piece of 4.1.2, of 3.4.1 or of 4,10
  if (/\p{N}/u.test(first) && /\p{N}[.,/-]$/u.test(text.slice(Math.max(0, from - 3), from))) return false
  return !(/\p{N}/u.test(last) && /^[.,/-]\p{N}/u.test(text.slice(to, to + 3)))
}

/** One apostrophe and one quotation mark for all the ways they are typed, then as `flat`. */
const plainOf = (s: string) => flat(s.replace(/[\u2018\u2019\u201a\u201b\u2032\u00b4\u02bc\uff07`]/g, "'").replace(/[\u201c\u201d\u201e\u201f\u00ab\u00bb\u300c\u300d\u300e\u300f\uff02]/g, '"'))

/** Word endings are taken off the same way in documents and questions, so `charged` finds `charges`. */
function stem(w: string): string {
  if (!/^[a-z]+$/.test(w) || w.length < 4) return w
  let s = w
  if (s.endsWith('ies') && s.length > 4) s = `${s.slice(0, -3)}y`
  else if (s.endsWith('s') && !/(ss|us|is)$/.test(s)) s = s.slice(0, -1)
  for (const end of ['ing', 'ed']) if (s.endsWith(end) && s.length - end.length >= 3 && !s.endsWith('eed') && /[aeiouy]/.test(s.slice(0, -end.length))) {
    s = s.slice(0, -end.length).replace(/([bdfgmnprt])\1$/, '$1')
    break
  }
  return s.length > 3 && s.endsWith('e') ? s.slice(0, -1) : s
}

/** `codes`: a name that ends in a number, such as WT-1, is one word and not also its parts. */
export function wordsOf(text: string, codes = false): string[] {
  const out: string[] = []
  const plain = text.normalize('NFKD').replace(/(?<=\p{Script=Latin})\p{M}+/gu, '').toLowerCase()
  for (const [w] of plain.matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:[-_./][\p{L}\p{M}\p{N}]+)*/gu)) {
    const parts = w.split(/[-_./]/)
    // a number such as SKU-1042 is found as it is written and without the dash
    if (parts.length > 1 && /\d/.test(w)) out.push(parts.join(''))
    if (codes && parts.length > 1 && /\d$/.test(w)) continue
    for (const p of parts) {
      if (NO_SPACES.test(p) && [...p].length > 1) { const c = [...p]; for (let i = 0; i + 1 < c.length; i++) out.push(c[i]! + c[i + 1]!) }
      else if (p.length > 1 || /\d/.test(p) ? !STOP.has(p) : false) out.push(stem(p))
    }
  }
  return out
}

const trigrams = (w: string) => { const p = `  ${w} `; return new Set(Array.from({ length: p.length - 2 }, (_, i) => p.slice(i, i + 3))) }
const alike = (a: Set<string>, b: Set<string>) => { let n = 0; for (const x of a) if (b.has(x)) n++; return (2 * n) / (a.size + b.size) }

export interface IndexedPassage {
  id: string
  document: string
  tags: string[]
  /** Title and headings: a word in them counts twice. */
  head: string
  body: string
  /** The words of the document alone, without what a model wrote about the passage. `exact` looks only here and in the head. Missing: the body. */
  own?: string
  /** Of length 1, so that a product of two is their cosine. */
  vector?: number[] | null
}
export interface Found { at: number; score: number; /** 0 to 1: the share of the question it covers, or its cosine. */ match: number }
export interface Ranked {
  at: number
  score: number
  match: number
  by: Partial<Record<SearchMethod, { rank: number; score: number; match: number }>>
}

const K1 = 1.2
const B = 0.75
/** A long email holds many words that no document has. No more than this many rare words are asked of a passage. */
const ENOUGH = 6
/** How alike two words must be for one to be taken for the other. */
const SAME_WORD = 0.45

/** The passages of one knowledge base in memory: BM25 over their words, and their vectors. */
export class PassageIndex {
  private terms = new Map<string, [number, number][]>()
  private lengths: number[] = []
  private mean = 1
  private shapes: [string, Set<string>][] | undefined
  private plain: string[] | undefined
  /** The best score of questions that have nothing to do with the documents. */
  readonly noise: { middle: number; spread: number } | undefined
  /** `strangers`: the vectors of `STRANGERS` by the same model. With them the index knows what an unrelated question scores here. */
  constructor(readonly passages: IndexedPassage[], strangers?: number[][]) {
    for (const [i, p] of passages.entries()) {
      const head = wordsOf(p.head)
      const words = [...head, ...head, ...wordsOf(p.body)]
      this.lengths.push(words.length)
      const n = new Map<string, number>()
      for (const w of words) n.set(w, (n.get(w) ?? 0) + 1)
      for (const [w, c] of n) { const l = this.terms.get(w); if (l) l.push([i, c]); else this.terms.set(w, [[i, c]]) }
    }
    this.mean = Math.max(1, this.lengths.reduce((a, b) => a + b, 0) / Math.max(1, passages.length))
    const tops = (strangers ?? []).flatMap((v) => this.meaning(v, () => true).slice(0, 1).map((f) => f.score))
    if (tops.length < 5) return
    // the middle and the usual distance from it, so that one stranger the documents do speak about changes nothing
    const middle = median(tops)
    this.noise = { middle, spread: Math.max(0.01, 1.4826 * median(tops.map((x) => Math.abs(x - middle)))) }
  }

  private rarity(count: number) {
    return Math.log(1 + (this.passages.length - count + 0.5) / (count + 0.5))
  }

  /** The word itself, or for `fuzzy` the closest word of the documents when none of them has it. */
  private resolve(word: string, fuzzy: boolean): { word: string; weight: number } | undefined {
    if (this.terms.has(word)) return { word, weight: 1 }
    if (!fuzzy || word.length < 4 || /\d/.test(word)) return undefined
    this.shapes ??= [...this.terms.keys()].filter((w) => w.length > 2 && !/\d/.test(w)).map((w) => [w, trigrams(w)])
    const mine = trigrams(word)
    let best: { word: string; weight: number } | undefined
    for (const [w, t] of this.shapes) {
      if (Math.abs(w.length - word.length) > 3) continue
      const weight = alike(mine, t)
      if (weight >= SAME_WORD && (!best || weight > best.weight)) best = { word: w, weight }
    }
    return best
  }

  words(question: string, fuzzy: boolean, may: (at: number) => boolean): Found[] {
    const asked = [...new Set(wordsOf(question))]
    const score = new Map<number, { score: number; got: number }>()
    const rarest = this.rarity(1)
    let all = 0
    for (const w of asked) {
      const r = this.resolve(w, fuzzy)
      const list = r ? this.terms.get(r.word)! : []
      const idf = this.rarity(list.length)
      // a word nobody wrote counts like a rare one, or in a small base two everyday words outweigh a good passage
      all += Math.min(idf, rarest)
      for (const [i, c] of list) {
        if (!may(i)) continue
        const s = score.get(i) ?? { score: 0, got: 0 }
        s.score += r!.weight * idf * ((c * (K1 + 1)) / (c + K1 * (1 - B + (B * this.lengths[i]!) / this.mean)))
        s.got += r!.weight * idf
        score.set(i, s)
      }
    }
    const need = Math.min(all, ENOUGH * rarest) || 1
    return [...score].map(([at, s]) => ({ at, score: s.score, match: Math.min(1, s.got / need) })).sort((a, b) => b.score - a.score || a.at - b.at)
  }

  /**
   * `exact`: the passages that hold the phrases of the question word for word. The score is how often they stand there,
   * the match the share of the phrases that do.
   */
  phrases(question: string, may: (at: number) => boolean): Found[] {
    const asked = phrasesOf(question)
    if (!asked.length) return []
    // a line break between the head and the words, which no phrase has, so that none is found across the two
    this.plain ??= this.passages.map((p) => `${plainOf(p.head)}\n${plainOf(p.own ?? p.body)}`)
    const out: Found[] = []
    for (const [at, text] of this.plain.entries()) {
      if (!may(at)) continue
      let got = 0
      let times = 0
      for (const phrase of asked) {
        let n = 0
        for (let i = text.indexOf(phrase); i >= 0;) {
          const here = whole(text, i, i + phrase.length)
          if (here) n++
          i = text.indexOf(phrase, i + (here ? phrase.length : 1))
        }
        if (n) { got++; times += n }
      }
      if (got) out.push({ at, score: times, match: got / asked.length })
    }
    return out.sort((a, b) => b.match - a.match || b.score - a.score || a.at - b.at)
  }

  /**
   * `terms`: the share of the question's words that a passage has. Every word counts the same, however rare it is. Of
   * two with the same share, the one the word search puts first comes first.
   */
  share(question: string, may: (at: number) => boolean): Found[] {
    const asked = [...new Set(wordsOf(question, true))]
    const got = new Map<number, number>()
    for (const w of asked) for (const [i] of this.terms.get(w) ?? []) if (may(i)) got.set(i, (got.get(i) ?? 0) + 1)
    const tie = new Map(this.words(question, false, may).map((f) => [f.at, f.score]))
    return [...got].map(([at, n]) => ({ at, score: n / asked.length, match: n / asked.length })).sort((a, b) => b.score - a.score || (tie.get(b.at) ?? 0) - (tie.get(a.at) ?? 0) || a.at - b.at)
  }

  meaning(vector: number[], may: (at: number) => boolean): Found[] {
    const out: Found[] = []
    for (const [at, p] of this.passages.entries()) {
      if (!p.vector || p.vector.length !== vector.length || !may(at)) continue
      let s = 0
      for (let i = 0; i < vector.length; i++) s += vector[i]! * p.vector[i]!
      out.push({ at, score: s, match: Math.max(0, Math.min(1, s)) })
    }
    return out.sort((a, b) => b.score - a.score || a.at - b.at)
  }
}

/**
 * The pairs of quotation marks. A straight one after a digit opens nothing, as it is the mark for inches. A single curly
 * one closes only where no letter follows, as the same mark is the apostrophe.
 */
const QUOTED = /(?<!\p{N})"([^"]+)"|\u201e([^\u201c\u201d"]+)[\u201c\u201d"]|\u201c([^\u201d]+)\u201d|\u00ab([^\u00bb]+)\u00bb|\u2039([^\u203a]+)\u203a|\u2018(.+?)\u2019(?![\p{L}\p{N}])|\u201a(.+?)[\u2018\u2019](?![\p{L}\p{N}])|\u300c([^\u300d]+)\u300d|\u300e([^\u300f]+)\u300f/gu
const trimmed = (s: string) => plainOf(s).replace(/^[\s.,;:!?"]+|[\s.,;:!?"]+$/g, '')

/**
 * What `exact` looks for: the parts of a question between quotation marks, or all of it when it has none. Capital
 * letters, the amount of white space, the kind of apostrophe or quotation mark, a mark at either end (`fee?`) and
 * brackets around all of it do not count.
 */
export function phrasesOf(question: string): string[] {
  const quoted = [...question.matchAll(QUOTED)].map((m) => trimmed(m.slice(1).find((g) => g !== undefined)!)).filter(Boolean)
  if (quoted.length) return [...new Set(quoted)]
  const all = trimmed(trimmed(question).replace(/^\(([^()]*)\)$|^\[([^[\]]*)\]$/, '$1$2'))
  return all ? [all] : []
}

export function unit(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1
  return v.map((x) => x / n)
}

const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2 }

/**
 * Everyday sentences about nothing in particular. Which cosine means "the same subject" differs from model to model (an
 * unrelated question scores 0.1 with one and 0.5 with another), so each base measures these against its own passages, and
 * a passage counts as found only when it scores clearly better than they do.
 */
export const STRANGERS = [
  'What is the weather like today?', 'Tell me a joke about cats.', 'How do I boil an egg?', 'Who won the football match last night?',
  'Can I speak to the president of the company?', 'I would like to learn to play the guitar.', 'What time does the train to the airport leave?',
  'Please write a poem about the sea.', 'My neighbour has a new dog.', 'Which film should we watch tonight?', 'Is there a job open in your team?',
  'How tall is the highest mountain in the world?', 'Do you sell gift cards?', 'We are planning a birthday party for Saturday.',
  'What is the capital of Australia?', 'My back hurts after running.', 'Could you add a dark theme?', 'What are your opening hours on Sunday?',
  'I want to become a partner of your company.', 'The children are playing in the garden.',
]

/** The least a passage must reach: the share of the question's words it covers, or its cosine while the noise is not known. */
export const LEAST: Record<Strictness, { words: number; meaning: number }> = {
  loose: { words: 0, meaning: 0 },
  normal: { words: 0.2, meaning: 0.3 },
  strict: { words: 0.45, meaning: 0.45 },
}
/** How many usual distances above the noise a passage must score to count as the same subject. */
const ABOVE: Record<Strictness, number> = { loose: 1, normal: 2, strict: 3.5 }
/** The usual constant of reciprocal rank fusion: the first places count more, but one method alone does not decide. */
const RRF = 60

/**
 * Puts the lists of several methods together by rank, because their scores cannot be compared: BM25 has no upper end and a
 * cosine does. Only passages that fit well enough are in it.
 */
export function order(index: PassageIndex, question: string, o: SearchSettings & { vector?: number[]; tags?: string[] }): Ranked[] {
  const may = (at: number) => !o.tags?.length || index.passages[at]!.tags.some((t) => o.tags!.includes(t))
  const all = new Map<number, Ranked>()
  for (const method of new Set(o.methods)) {
    if (method === 'meaning' && !o.vector) continue
    const found = method === 'meaning' ? index.meaning(o.vector!, may) : method === 'exact' ? index.phrases(question, may) : method === 'terms' ? index.share(question, may) : index.words(question, method === 'fuzzy', may)
    // a number that a person set counts for every method; without one, the level does, as it always did
    const least = typeof o.least === 'number' ? o.least : method !== 'meaning' ? LEAST[o.strictness].words : index.noise ? index.noise.middle + ABOVE[o.strictness] * index.noise.spread : LEAST[o.strictness].meaning
    for (const [i, f] of found.filter((x) => x.match >= least && x.score > 0).slice(0, o.candidates).entries()) {
      const r = all.get(f.at) ?? { at: f.at, score: 0, match: 0, by: {} }
      r.score += 1 / (RRF + i + 1)
      r.match = Math.max(r.match, f.match)
      r.by[method] = { rank: i + 1, score: f.score, match: f.match }
      all.set(f.at, r)
    }
  }
  return [...all.values()].sort((a, b) => b.score - a.score || b.match - a.match || a.at - b.at)
}

/** The first ones of a list, and not too many of one document. */
export function pick(index: PassageIndex, list: Ranked[], o: Pick<SearchSettings, 'take' | 'perDocument'>): Ranked[] {
  const per = new Map<string, number>()
  return list.filter((r) => {
    const d = index.passages[r.at]!.document
    const n = (per.get(d) ?? 0) + 1
    per.set(d, n)
    return n <= o.perDocument
  }).slice(0, o.take)
}

export const rank = (index: PassageIndex, question: string, o: SearchSettings & { vector?: number[]; tags?: string[] }): Ranked[] => pick(index, order(index, question, o), o)
