import type { Chunk, ChunkSettings } from './types.ts'

export interface SourceText {
  text: string
  /** Where each page starts in `text`, in order. */
  pages: { number: number; start: number }[]
  /** Lines a reader found to be headings (Word, Docling). Markdown and numbered headings are found without it. */
  headings?: string[]
}

/** A whole document in one passage still has to fit into what a model reads. */
const LARGEST = 20_000

interface Unit { start: number; end: number; path: string; /** The first row, when this is a later row of a table. */ lead: string }

const isRow = (line: string) => (line.match(/\||\t/g)?.length ?? 0) >= 1 && line.trim() !== ''
const isRule = (line: string) => /^[\s|:+-]+$/.test(line) && line.includes('-')

/** The level and words of a heading, or undefined. */
function headingOf(line: string, alone: boolean, known: Set<string>): { level: number; words: string } | undefined {
  const t = line.trim()
  const md = /^(#{1,6})\s+(.+?)\s*#*$/.exec(t)
  if (md) return { level: md[1]!.length, words: md[2]! }
  if (known.has(t)) return { level: 2, words: t }
  // "3.2 Returns" on a line of its own; an item of a list ends like a sentence or stands among others
  const n = /^(\d+(?:\.\d+)*)\.?\s+(\p{Lu}.{1,78})$/u.exec(t)
  if (n && alone && !/[.,;:!?]$/.test(t)) return { level: n[1]!.split('.').length + 1, words: t }
  return undefined
}

/** Paragraphs and table rows in order, each with the headings above it. */
function unitsOf(src: SourceText, own: boolean): Unit[] {
  const known = new Set((src.headings ?? []).map((h) => h.trim()).filter(Boolean))
  const lines: { start: number; end: number; text: string }[] = []
  for (const m of src.text.matchAll(/[^\n]*(?:\n|$)/g)) if (m[0]) lines.push({ start: m.index, end: m.index + m[0].length, text: m[0].replace(/[\n\f]+$/, '') })
  const out: Unit[] = []
  let path: { level: number; words: string }[] = []
  const here = () => path.map((p) => p.words).join(' > ')
  let open: Unit | undefined
  let row = ''
  const close = () => { if (open) out.push(open); open = undefined }
  for (const [i, l] of lines.entries()) {
    const blank = (j: number) => !lines[j] || lines[j]!.text.trim() === ''
    if (l.text.trim() === '') { close(); row = ''; continue }
    const h = headingOf(l.text, blank(i - 1) && blank(i + 1), known)
    if (h) {
      close()
      row = ''
      path = [...path.filter((p) => p.level < h.level), h]
      // with headings as borders they are kept in the path; otherwise the line is text like any other
      if (!own) out.push({ start: l.start, end: l.end, path: here(), lead: '' })
      continue
    }
    if (isRow(l.text) && (row || isRow(lines[i + 1]?.text ?? ''))) {
      close()
      out.push({ start: l.start, end: l.end, path: here(), lead: row })
      if (!row && !isRule(l.text)) row = l.text.trim()
      continue
    }
    row = ''
    if (open) open.end = l.end
    else open = { start: l.start, end: l.end, path: here(), lead: '' }
  }
  close()
  return out
}

/** Where sentences and the items of a list begin between two places. A line that only wraps, as in a PDF, begins nothing. */
function sentenceStarts(text: string, start: number, end: number): number[] {
  const out = [start]
  for (const m of text.slice(start, end).matchAll(/[.!?\u3002\uff01\uff1f\u06d4\u061f]["')\]]*\s+|[\u3002\uff01\uff1f]|\n{2,}|\n(?=[ \t]*(?:[-*\u2022]|\d+[.)])[ \t])/g)) {
    const at = start + m.index + m[0].length
    if (at < end) out.push(at)
  }
  return out
}

/** Cuts a stretch into pieces of at most `size`, between words where there are any. */
function byWords(text: string, start: number, end: number, size: number): [number, number][] {
  const out: [number, number][] = []
  let at = start
  while (end - at > size) {
    const gap = text.slice(at, at + size + 1).search(/\s\S*$/)
    // a word longer than half a passage is cut; so is a language that puts no spaces between words
    const cut = gap > size / 2 ? at + gap + 1 : at + size
    out.push([at, cut])
    at = cut
  }
  if (at < end) out.push([at, end])
  return out
}

/** Cuts a document into passages. The same text and settings always give the same passages. */
export function chunkText(src: SourceText, o: ChunkSettings): Chunk[] {
  const size = o.by === 'document' ? LARGEST : o.size
  const overlap = o.by === 'document' ? 0 : Math.min(o.overlap, Math.floor(size / 2))
  const { text } = src
  if (!text.trim()) return []
  const borders = o.by === 'headings'
  let units: Unit[] = o.by === 'document' || o.by === 'size' ? [{ start: 0, end: text.length, path: '', lead: '' }] : unitsOf(src, borders)
  // sentences are the smallest whole thing: what is longer than a passage is cut into them, and then between words
  units = units.flatMap((u) => {
    if (o.by !== 'sentences' && u.end - u.start <= size) return [u]
    const starts = o.by === 'size' ? [u.start] : sentenceStarts(text, u.start, u.end)
    return starts.flatMap((s, i) => byWords(text, s, starts[i + 1] ?? u.end, size).map(([start, end]) => ({ ...u, start, end })))
  })

  const spans: Unit[] = []
  let cur: Unit | undefined
  for (const u of units) {
    if (cur && (!borders || cur.path === u.path) && u.end - cur.start <= size) { cur.end = u.end; continue }
    const before = cur
    if (cur) spans.push(cur)
    cur = { ...u }
    if (!before || !overlap || (borders && before.path !== u.path) || u.lead) continue
    // repeat whole sentences of the passage before, or whole words when it has no sentence that short
    const from = Math.max(before.start, before.end - overlap)
    const back = sentenceStarts(text, before.start, before.end).find((s) => s >= from) ?? from + Math.max(0, text.slice(from, before.end).search(/\s\S/) + 1)
    if (back < before.end && u.end - back <= size + overlap) cur.start = back
  }
  if (cur) spans.push(cur)

  const out: Chunk[] = []
  for (const s of spans) {
    const raw = text.slice(s.start, s.end)
    const body = raw.trim()
    if (!body || isRule(body)) continue
    const start = s.start + raw.indexOf(body[0]!)
    let page = src.pages[0]?.number ?? 1
    for (const p of src.pages) if (p.start <= start) page = p.number
    out.push({ start, end: start + body.length, text: body, heading: s.path, lead: s.lead, page })
  }
  return out
}
