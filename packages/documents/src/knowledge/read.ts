import { isDocx, isPdf, type DocumentReader, type ReadResult } from '../types.ts'
import type { SourceText } from './chunk.ts'

const dec = new TextDecoder()
const isHtml = (ct: string, fn: string) => /^text\/html/i.test(ct) || /\.html?$/i.test(fn)
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', hellip: '...', rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', euro: '\u20ac', pound: '\u00a3', copy: '(c)' }

/** A page or a Word file as plain text that keeps its headings, lists and tables, which is what a passage is cut by. */
export function htmlToText(html: string): string {
  const cell = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  return html
    .replace(/<!--[\s\S]*?-->|<(script|style|noscript|svg|nav|footer|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi, (_, r: string) => `\n${[...r.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => cell(m[1]!)).join(' | ')}`)
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n: string, t: string) => `\n\n${'#'.repeat(Number(n))} ${cell(t)}\n\n`)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div|section|article|ul|ol|table|blockquote|pre|header|main|dl|dt|dd)\b[^>]*>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x?[\da-f]+|\w+);/gi, (all, e: string) => {
      if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? all
      const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1))
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' '
    })
    .replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** Lines of a PDF set clearly larger than its usual text. */
function largeLines(r: ReadResult): string[] {
  const heights = r.pages.flatMap((p) => p.blocks.flatMap((b) => (b.bbox ? [{ h: b.bbox[3] - b.bbox[1], n: b.text.length }] : []))).sort((a, b) => a.h - b.h)
  const half = heights.reduce((n, x) => n + x.n, 0) / 2
  let seen = 0
  const usual = heights.find((x) => (seen += x.n) >= half)?.h
  if (!usual) return []
  return r.pages.flatMap((p) => {
    const small = new Set(p.blocks.filter((b) => !b.bbox || b.bbox[3] - b.bbox[1] < usual * 1.15).map((b) => b.line))
    const some = new Set(p.blocks.map((b) => b.line))
    return p.text.split('\n').filter((t, i) => some.has(i) && !small.has(i) && /\p{L}/u.test(t) && t.trim().length <= 100)
  })
}

export interface ReadDocument extends SourceText {
  title?: string
  tags?: string[]
  warnings: string[]
}

/** `title:` and `tags:` at the top of a Markdown file, between two lines of dashes. */
function frontMatter(text: string): { text: string; title?: string; tags?: string[] } {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text)
  if (!m) return { text }
  const field = (name: string) => new RegExp(`^${name}:\\s*(.+)$`, 'm').exec(m[1]!)?.[1]?.trim().replace(/^["'[]|["'\]]$/g, '')
  return { text: text.slice(m[0].length), title: field('title'), tags: field('tags')?.split(',').map((t) => t.trim()).filter(Boolean) }
}

/** Reads any file the platform can read into one text with its pages and headings. */
export async function readForKnowledge(reader: DocumentReader, f: { data: Uint8Array; filename: string; contentType: string }): Promise<ReadDocument> {
  if (isHtml(f.contentType, f.filename)) {
    const html = dec.decode(f.data)
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]
    return { text: htmlToText(html.replace(/<head\b[\s\S]*?<\/head>/i, '')), pages: [{ number: 1, start: 0 }], warnings: [], ...(title ? { title: htmlToText(title) } : {}) }
  }
  if (isDocx(f.contentType, f.filename) && !/\.doc$/i.test(f.filename)) {
    const mammoth: any = await import('mammoth')
    const r = await (mammoth.convertToHtml ?? mammoth.default.convertToHtml)({ buffer: Buffer.from(f.data) }, { convertImage: { __mammothBrand: 'ImageConverter' }, ignoreEmptyParagraphs: true }).catch(() => undefined)
    if (r) return { text: htmlToText(String(r.value)), pages: [{ number: 1, start: 0 }], warnings: [] }
  }
  const r = await reader.read(f)
  const headings = [...r.pages.flatMap((p) => p.blocks.filter((b) => b.kind === 'heading').map((b) => b.text)), ...(isPdf(f.contentType, f.filename) ? largeLines(r) : [])]
  let text = ''
  const pages: { number: number; start: number }[] = []
  for (const p of r.pages) {
    if (text) text += '\n\n'
    pages.push({ number: p.number, start: text.length })
    // the name of a sheet is the only heading its rows have
    text += (p.label && r.pages.length > 1 ? `## ${p.label}\n\n` : '') + p.text.replace(/\r\n?/g, '\n')
  }
  const front = r.pages.length === 1 ? frontMatter(text) : { text }
  return { ...front, pages, headings, warnings: r.warnings }
}
