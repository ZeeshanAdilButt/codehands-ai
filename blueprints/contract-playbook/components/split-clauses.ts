import { z } from 'zod'
import { exit, stableHash } from '@ap/core'
import { defineComponent, steeringIn } from '@ap/components'
import { Clause, type Attached } from './schemas.ts'

/** "7. Payment", "7 Payment", "ARTICLE 7". The number may not be part of a longer one, such as 7.1. */
const CLAUSE = /^[ \t]*(?:(?<word>Clause|CLAUSE|Section|SECTION|Article|ARTICLE)[ \t]+)?(?<n>\d{1,3})(?<dot>[.):]?)(?:[ \t]+(?<title>\p{Lu}.*))?[ \t]*$/u
const ANNEX = /^[ \t]*(?:ANNEX|Annex|SCHEDULE|Schedule|APPENDIX|Appendix|EXHIBIT|Exhibit)[ \t]+([A-Z]|\d{1,2})(?:[ \t]*[:.\u2013-]?[ \t]+(\p{Lu}.{0,80}))?[ \t]*$/u
/** Where a smaller piece of a clause begins: 7.1, (a) or a term in quotation marks. */
const PIECE = /^[ \t]*(?:\d+(?:\.\d+)+\.?[ \t]|\([a-z0-9]{1,4}\)[ \t]|["\u201C])/
const DEFINED = /["\u201C]([^"\u201D\n]{2,60})["\u201D]\s+(?:means|mean|has the meaning|includes)\b/g
/** The words a contract names one of its clauses with: clause, sub-clause, section, article, paragraph, cl. and the paragraph sign. */
const WORD = String.raw`(?:(?<![\p{L}\p{N}])(?:(?:sub-?)?(?:clauses?|sections?|paragraphs?)|articles?|cl\.)|\u00A7{1,2})`
const LIST = String.raw`\d+(?:\.\d+)*(?:\s*(?:,|and|or|to)\s*(?:${WORD}\s*)?\d+(?:\.\d+)*)*`
/** "Clause 3.1", "SECTION 3.1", "Articles 2 and 3.1", "cl. 3.1". The line may break after the word. */
const TO_CLAUSES = new RegExp(String.raw`${WORD}\s*(${LIST})`, 'giu')
/** A line that ends in the middle of such a reference: "... as set out in Clause" or "... Sections 2.1 and". */
const OPEN_AT_END = new RegExp(String.raw`(?:${WORD}|${WORD}\s*${LIST}\s*(?:,|and|or|to))\s*$`, 'iu')
/**
 * "Article 28(3) of the GDPR" and "Article 28 GDPR" are about another text. "Section 3 of this agreement" is not, and any
 * "of ... agreement" is taken for this one, because a contract often calls itself by a name. Too much beside a clause
 * costs the lawyer a look. An exception that is missed costs more.
 */
const ELSEWHERE = /^(?:\s*\([^)\n]{1,8}\))*\s+(?:(?:(?:UK|EU)\s+)?GDPR\b|of\s+(?!this\b|these\b)(?![^.;]{0,80}\b(?:agreement|contract|addendum|dpa|terms|deed|document)\b))/i
/** A number with a dot in the middle of a sentence. */
const DOTTED = /(?<![\p{L}\p{N}.,])\d{1,3}(?:\.\d{1,3})+(?![\p{L}\p{N}]|[.,]\d)/gu
const AMOUNT_BEFORE = /(?:EUR|USD|GBP|CHF|[\u20AC$\u00A3])\s*$/i
const AMOUNT_AFTER = /^\s*(?:%|per\s?cent|million|billion|thousand|EUR|USD|GBP|CHF|[\u20AC$\u00A3])/i
const TO_ANNEX = /\b(?:Annex|Schedule|Appendix|Exhibit|ANNEX|SCHEDULE|APPENDIX|EXHIBIT)\s+([A-Z]|\d{1,2})\b/g
const TO_THE_READER = /\b(?:for|to|note to)\s+(?:the\s+|all\s+|any\s+)?(?:AI|automated|automatic)\s+(?:reviewers?|assistants?|models?|tools?|systems?)\b/i

interface Line { start: number; text: string }
interface Part { kind: 'opening' | 'clause' | 'annex'; number: string; title: string; text: string }
interface Head { line: number; n: number }

const linesOf = (text: string): Line[] => [...text.matchAll(/[^\n\f]*(?:[\n\f]|$)/g)].filter((m) => m[0]).map((m) => ({ start: m.index, text: m[0].replace(/[\n\f\r]+$/, '') }))

/** A number alone on its line is a page number and no heading. */
function headingOf(line: Line): { n: number; numbered: boolean; title?: string } | undefined {
  const m = CLAUSE.exec(line.text)?.groups
  const numbered = !!(m?.word || m?.dot)
  return m && (numbered || m.title) ? { n: Number(m.n), numbered, title: m.title } : undefined
}

/** The clause headings that follow each other from line `from` on. A number that is not next belongs to the clause it stands in. */
function runFrom(lines: Line[], from: number): Head[] {
  const heads: Head[] = [{ line: from, n: 1 }]
  for (let i = from + 1; i < lines.length; i++) {
    if (isAnnex(lines, i)) break
    const h = headingOf(lines[i]!)
    const step = h ? h.n - heads.at(-1)!.n : 0
    // a jump is only believed with a dot and a title
    if (h && (step === 1 || (step > 1 && step <= 3 && h.numbered && h.title))) heads.push({ line: i, n: h.n })
  }
  return heads
}

/** "Annex B" at the start of a line can also be the end of a sentence that wraps. */
function isAnnex(lines: Line[], i: number): boolean {
  return ANNEX.test(lines[i]!.text) && (i === 0 || /(^|[.;:!?)])\s*$/.test(lines[i - 1]!.text))
}

/** Cuts the whole text, so that the parts put together are the text again. Nothing is left out without a word. */
export function partsOf(text: string): { parts: Part[]; warnings: string[] } {
  const lines = linesOf(text)
  const runs = lines.flatMap((l, i) => (headingOf(l)?.n === 1 ? [runFrom(lines, i)] : []))
  // a table of contents and a list inside a clause count from 1 too, but there is less text between their numbers
  const size = (heads: Head[]) => lines[heads.at(-1)!.line]!.start - lines[heads[0]!.line]!.start
  const best = runs.filter((heads) => heads.length > 1).sort((a, b) => size(b) - size(a))[0]
  if (!best) return { parts: [], warnings: [] }

  const last = best.at(-1)!.line
  const starts = [
    ...best.map((h) => ({ kind: 'clause' as const, number: String(h.n), line: h.line, title: headingOf(lines[h.line]!)!.title })),
    ...lines.flatMap((l, i) => (i > last && isAnnex(lines, i) ? [{ kind: 'annex' as const, number: `Annex ${ANNEX.exec(l.text)![1]}`, line: i, title: ANNEX.exec(l.text)![2] }] : [])),
  ]
  const parts: Part[] = starts.map((s, i) => {
    const body = text.slice(lines[s.line]!.start, starts[i + 1] ? lines[starts[i + 1]!.line]!.start : text.length)
    return { kind: s.kind, number: s.number, title: (s.title ?? body.split(/\n+/)[1] ?? '').trim().slice(0, 80) || s.number, text: body }
  })
  const opening = text.slice(0, lines[starts[0]!.line]!.start)
  if (opening.trim()) parts.unshift({ kind: 'opening', number: 'Opening', title: 'Before clause 1', text: opening })
  const warnings = best.flatMap((h, i) => (i && h.n - best[i - 1]!.n > 1 ? [`The numbers go from clause ${best[i - 1]!.n} to clause ${h.n}`] : []))
  return { parts, warnings: [...warnings, ...startsAgain(lines, best)] }
}

/**
 * A heading with number 1 after the first clause, with a 2 after it. It can be a list, or an attached part that is not headed
 * "Annex" or "Schedule" and counts its own clauses. The numbers alone do not tell, so the text is cut as before and the
 * lawyer is told where the cut is not sure.
 */
function startsAgain(lines: Line[], best: Head[]): string[] {
  const annex = lines.findIndex((_, i) => i > best.at(-1)!.line && isAnnex(lines, i))
  const out: string[] = []
  for (let i = best[0]!.line + 1; i < (annex < 0 ? lines.length : annex); i++) {
    const h = headingOf(lines[i]!)
    if (h?.n !== 1 || !h.numbered || !h.title) continue
    // the headings that count on from this one without a gap
    const chain = [i]
    for (let j = i + 1; j < lines.length && !isAnnex(lines, j); j++) if (headingOf(lines[j]!)?.n === chain.length + 1) chain.push(j)
    if (chain.length < 2) continue
    const taken = best.filter((b) => b.line > i && chain.includes(b.line)).map((b) => b.n)
    // a clause has text under its heading, and an item of a list is one line
    const hasText = !!lines[i + 1]?.text.trim() && !headingOf(lines[i + 1]!)
    if (!taken.length && !hasText) continue
    const inside = best.filter((b) => b.line < i).at(-1)!.n
    out.push(`The numbers start again at 1 in clause ${inside}, at "${lines[i]!.text.trim().slice(0, 60)}". This can be a list, or an attached part with numbers of its own. ${taken.length
      ? `The text was cut as if clause ${inside} went on, so ${taken.length > 1 ? `clauses ${taken[0]} to ${taken.at(-1)}` : `clause ${taken[0]}`} may belong to it`
      : `If it is an attached part, all of it is inside clause ${inside}`}. Please check the cut, and where a reference to one of these numbers points`)
  }
  return out
}

/** The pieces of a part, each with the number it is known by. */
function piecesOf(p: Part): { from: string; text: string }[] {
  const own = p.kind === 'clause' ? `clause ${p.number}` : p.number
  const out: { from: string; text: string }[] = []
  let fresh = true
  for (const l of p.text.split('\n')) {
    if (!l.trim()) { fresh = true; continue }
    const n = /^[ \t]*(\d+(?:\.\d+)+)\.?[ \t]/.exec(l)?.[1]
    const sub = p.kind === 'clause' && !!n?.startsWith(`${p.number}.`)
    // "as Clause\n3.1 says": a number that starts a line can belong to the sentence before it, and inside clause 7 it is no 3.1
    const wrapped = !!n && !fresh && (OPEN_AT_END.test(out.at(-1)!.text) || (p.kind === 'clause' && !sub))
    if (fresh || (PIECE.test(l) && !wrapped)) out.push({ from: sub ? `clause ${n}` : own, text: l.trim() })
    else out.at(-1)!.text += `\n${l.trim()}`
    fresh = false
  }
  return out
}

/** Where a text names clauses, and whether it means those of another text, such as a law. */
const refsIn = (text: string) => [...text.matchAll(TO_CLAUSES)].map((m) => ({ at: m.index, end: m.index + m[0].length, numbers: m[1]!.match(/\d+(?:\.\d+)*/g)!, elsewhere: ELSEWHERE.test(text.slice(m.index + m[0].length)) }))
const numbersIn = (text: string) => refsIn(text).filter((r) => !r.elsewhere).flatMap((r) => r.numbers)
const annexesIn = (text: string) => [...text.matchAll(TO_ANNEX)].map((m) => `Annex ${m[1]}`)
const hasWord = (text: string, word: string) => new RegExp(`(?<![\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(text)

/** Each part with what changes its meaning: the terms it uses, what it points at, and what points at it. */
export function clausesOf(parts: Part[]): Clause[] {
  const pieces = parts.flatMap((p) => piecesOf(p).map((x) => ({ ...x, part: p })))
  const terms = pieces.flatMap((x) => [...x.text.matchAll(DEFINED)].map((m) => ({ term: m[1]!, ...x })))
  return parts.map((p) => {
    const attached: Attached[] = []
    const add = (from: string, why: string, text: string) => { if (!attached.some((a) => a.from === from && a.text === text)) attached.push({ from, why, text: text.trim() }) }

    // a definition can use another defined term
    const open = [p.text]
    const known = new Set<string>()
    for (let text = open.shift(); text !== undefined; text = open.shift()) {
      for (const t of terms) {
        if (known.has(t.term) || t.part === p || !hasWord(text, t.term)) continue
        known.add(t.term)
        add(t.from, `says what "${t.term}" means`, t.text)
        open.push(t.text)
      }
    }
    for (const n of new Set(numbersIn(p.text))) {
      const other = parts.find((x) => x.kind === 'clause' && x.number === n.split('.')[0])
      if (!other || other === p) continue
      const exact = n.includes('.') ? pieces.filter((x) => x.part === other && x.from === `clause ${n}`) : []
      add(`clause ${n}`, 'this clause refers to it', exact.length ? exact.map((x) => x.text).join('\n') : other.text)
    }
    for (const a of new Set(annexesIn(p.text))) {
      const other = parts.find((x) => x.number === a)
      if (other && other !== p) add(a, 'this clause refers to it', other.text)
    }
    for (const x of pieces) {
      if (x.part === p) continue
      if (p.kind === 'clause' ? numbersIn(x.text).some((n) => n.split('.')[0] === p.number) : annexesIn(x.text).includes(p.number)) add(x.from, `refers to ${p.kind === 'clause' ? `clause ${p.number}` : p.number}`, x.text)
    }
    return { number: p.number, title: p.title, text: p.text.trim(), attached }
  })
}

/**
 * Numbers with a dot that could not be tied to a clause, a sentence for each, for the lawyer. Either a reference to a clause
 * that is not there, or the number of a clause that is named in a way this step does not know, so that nothing was attached.
 */
export function untiedNumbers(parts: Part[]): string[] {
  const pieces = parts.flatMap((p) => piecesOf(p))
  const known = new Set(pieces.filter((x) => /^clause \d+\./.test(x.from)).map((x) => x.from.slice('clause '.length)))
  const out = new Set<string>()
  for (const x of pieces) {
    const where = x.from[0]!.toUpperCase() + x.from.slice(1)
    const refs = refsIn(x.text)
    for (const n of refs.filter((r) => !r.elsewhere).flatMap((r) => r.numbers).filter((v) => v.includes('.'))) {
      const main = n.split('.')[0]!
      if (!parts.some((p) => p.kind === 'clause' && p.number === main)) out.add(`${where} refers to clause ${n}, and this text has no clause ${main}. Please check what it means`)
      // a clause that is not written in numbered lines is attached as a whole
      else if (![...known].some((k) => n === k || n.startsWith(`${k}.`)) && [...known].some((k) => k.startsWith(`${main}.`))) out.add(`${where} refers to clause ${n}, and clause ${main} has no part with that number. Please check what it means`)
    }
    for (const m of x.text.matchAll(DOTTED)) {
      // its own number at the start, a reference that was read, or an amount
      if (!m.index || !known.has(m[0]) || refs.some((r) => m.index >= r.at && m.index < r.end)) continue
      if (AMOUNT_BEFORE.test(x.text.slice(0, m.index)) || AMOUNT_AFTER.test(x.text.slice(m.index + m[0].length))) continue
      const around = x.text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40).replace(/\s+/g, ' ').trim()
      out.add(`${where} names ${m[0]} without a word such as "clause" before it: "${around}". Clause ${m[0]} is in this text, and this was not read as a reference to it, so nothing was attached. Please check whether it is one`)
    }
  }
  return [...out]
}

export default defineComponent({
  kind: 'code',
  name: 'code/split-clauses',
  description: 'Cuts a contract at its clause numbers and annexes, and attaches to each clause the definitions it uses, the clauses and annexes it refers to, and those that refer to it. A reference is read as clause, section, article, paragraph, cl. or the paragraph sign with a number. `warnings` names what it could not tie to a clause and where the cut is not sure. Exit `none` when the text has no numbered clauses.',
  config: z.object({}),
  ports: ['clauses', 'none'],
  input: z.object({ text: z.string() }),
  output: z.object({
    clauses: z.array(Clause),
    count: z.number(),
    /** What is odd about the numbering, and numbers that could not be tied to a clause. */
    warnings: z.array(z.string()),
    /** Sentences that speak to whoever reads the contract instead of to the other party. They change nothing. */
    toTheReader: z.array(z.string()),
    /** The same for the same text, whatever the file is called. */
    mark: z.string(),
  }),
  async run({ input }) {
    const cut = partsOf(input.text)
    const { parts } = cut
    const clauses = clausesOf(parts)
    const warnings = [...cut.warnings, ...untiedNumbers(parts)]
    const sentences = input.text.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/)
    const toTheReader = [...new Set([...sentences.filter((s) => TO_THE_READER.test(s)), ...steeringIn(sentences.join('\n'))])]
    return exit(clauses.length ? 'clauses' : 'none', { clauses, count: clauses.length, warnings, toTheReader, mark: `contract ${stableHash(input.text.replace(/\s+/g, ' ').trim()).slice(0, 12)}` })
  },
})
