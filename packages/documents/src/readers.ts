import { isDocx, isImage, isPdf, isText, isXlsx, NoReaderError, type Block, type DocumentReader, type PageText, type ReadInput, type ReadResult } from './types.ts'

const dec = new TextDecoder()

/** Turns positioned text items into lines (grouped by baseline) and a layout-preserving text. */
export function layoutLines(items: { str: string; x: number; y: number; w: number; h: number }[], pageHeight: number): { text: string; blocks: Block[] } {
  const live = items.filter((i) => i.str.trim() !== '')
  // pdf y grows upwards; use top-left origin from here on
  const rows: { y: number; items: typeof live }[] = []
  for (const it of [...live].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const row = rows.find((r) => Math.abs(r.y - it.y) <= Math.max(2, it.h * 0.4))
    if (row) row.items.push(it)
    else rows.push({ y: it.y, items: [it] })
  }
  rows.sort((a, b) => b.y - a.y)
  const blocks: Block[] = []
  const lines: string[] = []
  rows.forEach((row, line) => {
    row.items.sort((a, b) => a.x - b.x)
    let out = ''
    let cursor = 0
    let prevEnd: number | undefined
    for (const it of row.items) {
      const charW = it.w / Math.max(1, it.str.length) || 5
      if (prevEnd !== undefined) {
        const gap = it.x - prevEnd
        // a gap wider than about one space becomes spaces in proportion, so columns stay apart
        const n = gap > charW * 0.6 ? Math.max(1, Math.round(gap / charW)) : 0
        out += ' '.repeat(n)
      }
      cursor = out.length
      void cursor
      out += it.str
      prevEnd = it.x + it.w
      blocks.push({ text: it.str.trim(), bbox: [round(it.x), round(pageHeight - (it.y + it.h)), round(it.x + it.w), round(pageHeight - it.y)], line, kind: 'span' })
    }
    lines.push(out.replace(/\s+$/, ''))
  })
  return { text: lines.join('\n'), blocks }
}
const round = (n: number) => Math.round(n * 100) / 100

/** Text PDFs with pdf.js (Apache-2.0, Mozilla). No OCR: a page with no text layer is reported, not guessed. */
export class PdfJsReader implements DocumentReader {
  name = 'pdfjs'
  canRead(ct: string, fn: string) {
    return isPdf(ct, fn)
  }
  async read(input: ReadInput): Promise<ReadResult> {
    const pdfjs: any = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const task = pdfjs.getDocument({ data: new Uint8Array(input.data), useSystemFonts: true, isEvalSupported: false, verbosity: 0 })
    const doc = await task.promise
    const pages: PageText[] = []
    const warnings: string[] = []
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n)
      const vp = page.getViewport({ scale: 1 })
      const tc = await page.getTextContent()
      const items = (tc.items as any[])
        .filter((i) => typeof i.str === 'string')
        .map((i) => ({ str: i.str as string, x: i.transform[4] as number, y: i.transform[5] as number, w: i.width as number, h: (i.height as number) || Math.abs(i.transform[3]) || 10 }))
      const { text, blocks } = layoutLines(items, vp.height)
      if (!text.trim()) warnings.push(`page ${n} has no text layer (a scan?). An OCR reader is needed for it.`)
      pages.push({ number: n, text, width: round(vp.width), height: round(vp.height), blocks })
      page.cleanup()
    }
    await task.destroy()
    return { reader: this.name, readerVersion: pdfjs.version, ocr: false, pages, warnings }
  }
}

/** Word (.docx) with mammoth. No page breaks without rendering, so the document is one page; paragraphs are blocks. */
export class DocxReader implements DocumentReader {
  name = 'mammoth'
  canRead(ct: string, fn: string) {
    return isDocx(ct, fn) && !/\.doc$/i.test(fn)
  }
  async read(input: ReadInput): Promise<ReadResult> {
    const mammoth: any = await import('mammoth')
    const r = await mammoth.extractRawText({ buffer: Buffer.from(input.data) })
    const lines = String(r.value).split(/\r?\n/)
    const blocks: Block[] = []
    lines.forEach((t, line) => t.trim() && blocks.push({ text: t.trim(), line, kind: 'paragraph' }))
    return { reader: this.name, ocr: false, pages: [{ number: 1, text: lines.join('\n').trim(), blocks }], warnings: ['Word files have no fixed pages; this is one page in reading order, without positions.', ...(r.messages ?? []).map((m: any) => m.message)] }
  }
}

/** What a cell shows. A formula that was never worked out has no value, which is not the same as an empty cell. */
function cellText(v: any): string | undefined {
  if (v == null) return ''
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  if (typeof v !== 'object') return String(v)
  if (v.richText) return v.richText.map((x: any) => x.text).join('')
  if ('formula' in v || 'sharedFormula' in v) return v.result == null ? undefined : cellText(v.result)
  return String(v.text?.richText ? cellText(v.text) : (v.text ?? v.error ?? ''))
}

/**
 * Excel (.xlsx) with exceljs. One page per sheet; a row is a line (cells joined by tabs, an empty cell stays an empty
 * place so every value is under its heading); each cell is a block with its address. What a person who opens the sheet
 * does not see (hidden rows, columns and sheets, formulas without a value) is in the warnings.
 */
export class XlsxReader implements DocumentReader {
  name = 'exceljs'
  canRead(ct: string, fn: string) {
    return isXlsx(ct, fn) && !/\.xls$/i.test(fn)
  }
  async read(input: ReadInput): Promise<ReadResult> {
    const ExcelJS: any = await import('exceljs')
    const wb = new (ExcelJS.default?.Workbook ?? ExcelJS.Workbook)()
    await wb.xlsx.load(Buffer.from(input.data) as any)
    const pages: PageText[] = []
    const warnings: string[] = []
    wb.eachSheet((ws: any, id: number) => {
      const blocks: Block[] = []
      const lines: string[] = []
      const noValue: string[] = []
      const hiddenRows: number[] = []
      const usedColumns = new Set<number>()
      ws.eachRow({ includeEmpty: false }, (row: any, rowNumber: number) => {
        const cells: string[] = []
        const line = lines.length
        row.eachCell({ includeEmpty: true }, (cell: any, column: number) => {
          const s = cellText(cell.value)
          if (s === undefined) noValue.push(cell.address)
          cells.push(s ?? '')
          if (!s?.trim()) return
          usedColumns.add(column)
          blocks.push({ text: s.trim(), cell: cell.address, line, kind: 'table-cell' })
        })
        if (row.hidden && cells.some((c) => c.trim())) hiddenRows.push(rowNumber)
        lines.push(cells.join('\t').trimEnd())
      })
      const hiddenColumns = [...usedColumns].sort((a, b) => a - b).filter((n) => ws.getColumn(n).hidden).map((n) => ws.getColumn(n).letter)
      const say = (what: string, which: (string | number)[]) => which.length && warnings.push(`sheet "${ws.name}": ${what}${which.length > 1 ? 's' : ''} ${which.join(', ')} ${which.length > 1 ? 'are' : 'is'} hidden`)
      if (ws.state && ws.state !== 'visible') warnings.push(`sheet "${ws.name}" is hidden`)
      say('row', hiddenRows)
      say('column', hiddenColumns)
      if (noValue.length) warnings.push(`sheet "${ws.name}": no value was saved for the formula in ${noValue.join(', ')}`)
      pages.push({ number: id, text: lines.join('\n'), label: ws.name, blocks })
    })
    return { reader: this.name, ocr: false, pages, warnings }
  }
}

export class PlainReader implements DocumentReader {
  name = 'plain'
  canRead(ct: string, fn: string) {
    return isText(ct, fn)
  }
  async read(input: ReadInput): Promise<ReadResult> {
    const t = dec.decode(input.data)
    const blocks: Block[] = []
    t.split(/\r?\n/).forEach((l, line) => l.trim() && blocks.push({ text: l.trim(), line, kind: 'paragraph' }))
    return { reader: this.name, ocr: false, pages: [{ number: 1, text: t, blocks }], warnings: [] }
  }
}

/** The pure JavaScript fallback: text PDFs, .docx, .xlsx, plain text. Images and scans need an OCR reader (Docling). */
export class PureJsReader implements DocumentReader {
  name = 'pure-js'
  private readers = [new PdfJsReader(), new DocxReader(), new XlsxReader(), new PlainReader()]
  canRead(ct: string, fn: string) {
    return this.readers.some((r) => r.canRead(ct, fn))
  }
  async read(input: ReadInput): Promise<ReadResult> {
    const r = this.readers.find((x) => x.canRead(input.contentType, input.filename))
    if (!r) {
      if (isImage(input.contentType, input.filename)) throw new NoReaderError(`${input.filename} is an image. Reading a scan needs OCR, and the Docling reader is not set up here (set DOCLING_PYTHON).`)
      throw new NoReaderError(`no reader for ${input.contentType || 'this file type'} (${input.filename})`)
    }
    return r.read(input)
  }
}
