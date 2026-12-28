import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { PDFDocument, StandardFonts, TextRenderingMode, clipEvenOdd, cmyk, degrees, endPath, lineTo, moveTo, popGraphicsState, pushGraphicsState, rgb, setTextRenderingMode, type PDFFont, type PDFPage } from 'pdf-lib'
import { PureJsReader } from '@ap/documents'

vi.setConfig({ testTimeout: 240000 })
const reader = new PureJsReader()
const SEEN = 'Item: BOLT-M8 | qty 200 | price 0.12'
const SECRET = 'Item: PLATE-200 | qty 100 | price 45.00'
const scan = () => readFileSync(fileURLToPath(new URL('../../../fixtures/documents/po-3107-scan.jpg', import.meta.url)))

async function warningsOf(draw: (p: PDFPage, font: PDFFont, doc: PDFDocument) => unknown) {
  const doc = await PDFDocument.create()
  const page = doc.addPage([595, 420])
  const font = await doc.embedFont(StandardFonts.Courier)
  page.drawText(SEEN, { x: 40, y: 380, size: 11, font })
  await draw(page, font, doc)
  const r = await reader.read({ data: await doc.save(), filename: 'po.pdf', contentType: 'application/pdf' })
  expect(r.pages[0].text).toContain(SEEN)
  return r.warnings
}
const invisible = (p: PDFPage, font: PDFFont, text: string) => {
  p.pushOperators(pushGraphicsState(), setTextRenderingMode(TextRenderingMode.Invisible))
  p.drawText(text, { x: 40, y: 200, size: 11, font })
  p.pushOperators(popGraphicsState())
}

describe('text in a PDF that a person does not see', () => {
  const at = { x: 40, y: 200, size: 11 }
  const dark = rgb(0.1, 0.1, 0.3)
  const hidden: Record<string, (p: PDFPage, font: PDFFont, doc: PDFDocument) => unknown> = {
    'white on the page': (p, font) => p.drawText(SECRET, { ...at, font, color: rgb(1, 1, 1) }),
    'nearly white': (p, font) => p.drawText(SECRET, { ...at, font, color: rgb(0.98, 0.98, 0.98) }),
    'white made of printing inks': (p, font) => p.drawText(SECRET, { ...at, font, color: cmyk(0, 0, 0, 0) }),
    'dark on a bar of the same colour': (p, font) => { p.drawRectangle({ x: 20, y: 190, width: 500, height: 30, color: dark }); p.drawText(SECRET, { ...at, font, color: dark }) },
    'fully transparent': (p, font) => p.drawText(SECRET, { ...at, font, opacity: 0 }),
    'too small to read': (p, font) => p.drawText(SECRET, { ...at, size: 0.5, font }),
    'outside the page': (p, font) => p.drawText(SECRET, { ...at, y: 900, font }),
    'drawn as invisible': (p, font) => invisible(p, font, SECRET),
    'white on a page that is turned': (p, font) => { p.setRotation(degrees(90)); p.drawText(SECRET, { ...at, font, color: rgb(1, 1, 1) }) },
    'white, in a part that is a drawing of its own': async (p, _font, doc) => {
      const other = await PDFDocument.create()
      const f = await other.embedFont(StandardFonts.Courier)
      other.addPage([400, 100]).drawText(SECRET, { x: 10, y: 50, size: 11, font: f, color: rgb(1, 1, 1) })
      const [part] = await doc.embedPdf(await other.save())
      p.drawPage(part, { x: 40, y: 100 })
    },
  }
  for (const [name, draw] of Object.entries(hidden)) {
    it(`names it: ${name}`, async () => {
      expect(await warningsOf(draw)).toEqual([`page 1 has hidden text, which a person who opens it does not see: "${SECRET}"`])
    })
  }

  const visible: Record<string, (p: PDFPage, font: PDFFont, doc: PDFDocument) => unknown> = {
    'white on a dark bar': (p, font) => { p.drawRectangle({ x: 20, y: 190, width: 500, height: 30, color: dark }); p.drawText('Item  Qty  Price', { ...at, font, color: rgb(1, 1, 1) }) },
    'dark on a bar that is turned': (p, font) => { p.drawRectangle({ x: 20, y: 190, width: 500, height: 30, color: rgb(0.9, 0.9, 0.9), rotate: degrees(3) }); p.drawText('Total', { ...at, font }) },
    'in a box with a shadow, which is a dark area with a hole in it': (p, font) => {
      const box = (x: number, y: number, w: number, h: number) => [moveTo(x, y), lineTo(x + w, y), lineTo(x + w, y + h), lineTo(x, y + h), lineTo(x, y)]
      p.pushOperators(pushGraphicsState(), ...box(0, 150, 595, 120), ...box(20, 190, 500, 30), clipEvenOdd(), endPath())
      p.drawRectangle({ x: 10, y: 180, width: 520, height: 50, color: rgb(0, 0, 0) })
      p.pushOperators(popGraphicsState())
      p.drawText('Total', { ...at, font })
    },
    'light grey': (p, font) => p.drawText('Page 1 of 1', { ...at, font, color: rgb(0.75, 0.75, 0.75) }),
    'small print': (p, font) => p.drawText('Our terms apply.', { ...at, size: 4, font }),
    'inside a thin frame': (p, font) => { p.drawRectangle({ x: 20, y: 190, width: 500, height: 30, borderColor: rgb(0, 0, 0), borderWidth: 1 }); p.drawText('Total', { ...at, font }) },
    'dark in a frame that is a filled shape': (p, font) => { p.drawSvgPath('M 0 0 H 500 V 60 H 0 Z M 2 2 V 58 H 498 V 2 Z', { x: 20, y: 230, color: rgb(0, 0, 0) }); p.drawText('Total', { ...at, font }) },
    'white on a picture': async (p, font, doc) => { p.drawImage(await doc.embedJpg(scan()), { x: 0, y: 0, width: 595, height: 300 }); p.drawText('Sale', { ...at, font, color: rgb(1, 1, 1) }) },
    'the text of a scanner over its picture': async (p, font, doc) => { p.drawImage(await doc.embedJpg(scan()), { x: 0, y: 0, width: 595, height: 300 }); invisible(p, font, SECRET) },
    'the text of a scanner under its picture': async (p, font, doc) => { invisible(p, font, SECRET); p.drawImage(await doc.embedJpg(scan()), { x: 0, y: 0, width: 595, height: 300 }) },
  }
  for (const [name, draw] of Object.entries(visible)) {
    it(`says nothing: ${name}`, async () => {
      expect(await warningsOf(draw)).toEqual([])
    })
  }

  it('puts words that were placed one by one back together, and keeps a long text short', async () => {
    const white = rgb(1, 1, 1)
    const [w] = await warningsOf((p, font) => ['100', 'steel', 'plates'].forEach((t, i) => p.drawText(t, { ...at, x: 40 + i * 60, font, color: white })))
    expect(w).toContain('"100 steel plates"')
    const [long] = await warningsOf((p, font) => p.drawText('x'.repeat(300), { ...at, size: 2, font, color: white }))
    expect(long).toContain(`"${'x'.repeat(160)}..."`)
  })
})
