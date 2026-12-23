/**
 * Reading a document into pages of text with positions (keep the original, text per page,
 * which reader was used, what was extracted from which page, and a link from every field to its page).
 */

/** A piece of text with where it is. PDF and images: page coordinates in points, origin top left. Sheets: a cell. */
export interface Block {
  text: string
  /** [x0, y0, x1, y1] on the page, origin top left. Missing for Word text and sheets. */
  bbox?: [number, number, number, number]
  /** Spreadsheet cell such as `B7`. */
  cell?: string
  /** Index of the text line on the page this block belongs to. */
  line: number
  kind?: 'span' | 'heading' | 'table-cell' | 'paragraph'
}

export interface PageText {
  /** 1 based. A sheet is a page; a Word file is one page (it has no fixed pages without rendering). */
  number: number
  /** Text of the whole page with layout: one line per visual line, wide gaps kept as spaces or tabs. */
  text: string
  width?: number
  height?: number
  /** Sheet name for spreadsheets. */
  label?: string
  blocks: Block[]
}

export interface ReadResult {
  /** Which reader made this: `docling`, `pdfjs`, `mammoth`, `exceljs`, `plain`. */
  reader: string
  readerVersion?: string
  /** True when characters came from OCR (a scan or an image), not from the file's own text. */
  ocr: boolean
  pages: PageText[]
  warnings: string[]
}

export interface ReadInput {
  data: Uint8Array
  filename: string
  contentType: string
  /** Fires when nobody is waiting for the result any more. */
  signal?: AbortSignal
}

export interface DocumentReader {
  name: string
  canRead(contentType: string, filename: string): boolean
  read(input: ReadInput): Promise<ReadResult>
}

/** The file needs a reader the platform does not have here (OCR for a scan, for example). The error says which. */
export class NoReaderError extends Error {
  readonly fatal = true
  constructor(message: string) {
    super(message)
  }
}

export const isPdf = (ct: string, fn: string) => /pdf/i.test(ct) || /\.pdf$/i.test(fn)
export const isDocx = (ct: string, fn: string) => /wordprocessingml|msword/i.test(ct) || /\.docx?$/i.test(fn)
export const isXlsx = (ct: string, fn: string) => /spreadsheetml|ms-excel/i.test(ct) || /\.xlsx?$/i.test(fn)
export const isImage = (ct: string, fn: string) => /^image\//i.test(ct) || /\.(png|jpe?g|tiff?|bmp|webp)$/i.test(fn)
export const isText = (ct: string, fn: string) => /^text\/|json|csv/i.test(ct) || /\.(txt|csv|md)$/i.test(fn)
