// Makes the synthetic purchase order used by the order intake tests: fixtures/documents/po-3107.pdf.
// Run: pnpm --dir packages/documents exec tsx scripts/make-sample-order-pdf.ts
// Everything on the page is invented. The layout mimics a real buyer's PO: letterhead, header block, an address block,
// a table with columns, totals and terms, so the reader has real layout to cope with.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const out = resolve(dirname(fileURLToPath(import.meta.url)), '../../../fixtures/documents/po-3107.pdf')

const doc = await PDFDocument.create()
doc.setTitle('Purchase Order PO-3107')
doc.setCreationDate(new Date('2026-11-09T09:00:00Z'))
doc.setModificationDate(new Date('2026-11-09T09:00:00Z'))
const page = doc.addPage([595.28, 841.89]) // A4
const reg = await doc.embedFont(StandardFonts.Helvetica)
const bold = await doc.embedFont(StandardFonts.HelveticaBold)
const H = 841.89
const text = (s: string, x: number, y: number, o: { size?: number; bold?: boolean; right?: boolean } = {}) => {
  const font = o.bold ? bold : reg
  const size = o.size ?? 10
  const w = font.widthOfTextAtSize(s, size)
  page.drawText(s, { x: o.right ? x - w : x, y: H - y, size, font, color: rgb(0.1, 0.1, 0.1) })
}

// letterhead
text('NORTHWIND TRADERS', 50, 60, { size: 18, bold: true })
text('1200 Harbour Road, Unit 4  -  Seattle, WA 98101', 50, 76, { size: 8 })
text('accounts@northwind.example  -  +1 206 555 0148', 50, 87, { size: 8 })
page.drawLine({ start: { x: 50, y: H - 98 }, end: { x: 545, y: H - 98 }, thickness: 1, color: rgb(0.2, 0.2, 0.2) })

text('PURCHASE ORDER', 50, 125, { size: 16, bold: true })
text('PO number:', 360, 120, { bold: true })
text('PO-3107', 545, 120, { right: true })
text('PO date:', 360, 134, { bold: true })
text('2026-11-09', 545, 134, { right: true })
text('Payment terms:', 360, 148, { bold: true })
text('Net 30', 545, 148, { right: true })

text('Bill to', 50, 160, { bold: true })
text('Northwind Traders', 50, 174)
text('Accounts Payable', 50, 186)
text('1200 Harbour Road, Unit 4, Seattle, WA 98101', 50, 198)

text('Ship to', 50, 222, { bold: true })
text('Northwind Traders - Receiving Dock 4', 50, 236)
text('88 Industrial Way, Tukwila, WA 98188', 50, 248)

// table
const cols = { sku: 50, desc: 140, qty: 365, price: 450, amount: 545 }
const y0 = 290
page.drawRectangle({ x: 45, y: H - y0 - 5, width: 505, height: 18, color: rgb(0.92, 0.92, 0.92) })
text('SKU', cols.sku, y0, { bold: true })
text('Description', cols.desc, y0, { bold: true })
text('Qty', cols.qty, y0, { bold: true, right: true })
text('Unit price', cols.price, y0, { bold: true, right: true })
text('Amount', cols.amount, y0, { bold: true, right: true })
const lines: [string, string, number, number][] = [
  ['BOLT-M8', 'Hex bolt M8', 500, 0.12],
  ['NUT-M8', 'Hex nut M8', 500, 0.05],
  ['PLATE-200', 'Steel plate 200mm', 10, 45],
  ['PIPE-50', 'Steel pipe 50mm', 24, 12.5],
]
let y = y0 + 22
let total = 0
for (const [sku, desc, qty, price] of lines) {
  const amount = qty * price
  total += amount
  text(sku, cols.sku, y)
  text(desc, cols.desc, y)
  text(String(qty), cols.qty, y, { right: true })
  text(price.toFixed(2), cols.price, y, { right: true })
  text(amount.toFixed(2), cols.amount, y, { right: true })
  y += 18
}
page.drawLine({ start: { x: 45, y: H - y + 6 }, end: { x: 550, y: H - y + 6 }, thickness: 0.5, color: rgb(0.5, 0.5, 0.5) })
y += 10
text('Subtotal', cols.price, y, { right: true, bold: true })
text(total.toFixed(2), cols.amount, y, { right: true })
text('Currency: USD', 50, y)
y += 40
text('Terms and notes', 50, y, { bold: true })
text('Deliver to Dock 4 between 07:00 and 15:00. Quote the PO number on every delivery note and invoice.', 50, y + 14, { size: 9 })
text('Partial shipments accepted. Backorders to follow within 10 working days.', 50, y + 26, { size: 9 })
text('Authorised by: P. Lee, Purchasing', 50, y + 60, { size: 9 })
text('Page 1 of 1', 545, 810, { right: true, size: 8 })

mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, await doc.save())
console.log(`wrote ${out}`)
