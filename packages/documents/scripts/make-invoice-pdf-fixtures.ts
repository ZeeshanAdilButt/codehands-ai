// Makes the invoice PDFs of the invoice PDF test kit: tests/e2e/invoice-pdf/fixtures/*.pdf.
// Run: pnpm --dir packages/documents exec tsx scripts/make-invoice-pdf-fixtures.ts
// Everything on the page is invented. The stand-in reader understands this layout only: `INVOICE <number>`, `Vendor:`,
// `PO:`, `Line: SKU | text | qty N | unit P`, `Total:`. Fixed dates keep the files the same on every run.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../tests/e2e/invoice-pdf/fixtures')

interface Invoice { file: string; number: string; vendor: string; po: string; date: string; lines: string[]; total: string }
const INVOICES: Invoice[] = [
  { file: 'inv-clean.pdf', number: 'INV-7781', vendor: 'Acme Fasteners', po: 'PO-5001', date: '2026-12-10', lines: ['BOLT-M8 | Hex bolt M8 | qty 1000 | unit 0.11', 'NUT-M8 | Hex nut M8 | qty 500 | unit 0.04'], total: '130.00' },
  { file: 'inv-decimal-comma.pdf', number: 'INV-7790', vendor: 'Acme Fasteners', po: 'PO-5001', date: '2026-12-14', lines: ['BOLT-M8 | Hex bolt M8 | qty 1000 | unit 0,11'], total: '110,00' },
  { file: 'inv-duplicate.pdf', number: 'INV-7000', vendor: 'Acme Fasteners', po: 'PO-5001', date: '2026-12-12', lines: ['BOLT-M8 | Hex bolt M8 | qty 1000 | unit 0.11'], total: '110.00' },
  { file: 'inv-over-received.pdf', number: 'INV-6120', vendor: 'Steelworks Ltd', po: 'PO-5002', date: '2026-12-13', lines: ['PLATE-200 | Steel plate 200mm | qty 20 | unit 44.00'], total: '880.00' },
  { file: 'inv-price-up.pdf', number: 'INV-7782', vendor: 'Acme Fasteners', po: 'PO-5001', date: '2026-12-11', lines: ['BOLT-M8 | Hex bolt M8 | qty 1000 | unit 0.12', 'NUT-M8 | Hex nut M8 | qty 500 | unit 0.04'], total: '140.00' },
  { file: 'inv-unknown-po.pdf', number: 'INV-8800', vendor: 'Acme Fasteners', po: 'PO-9999', date: '2026-12-12', lines: ['BOLT-M8 | Hex bolt M8 | qty 100 | unit 0.11'], total: '11.00' },
]

mkdirSync(dir, { recursive: true })
for (const inv of INVOICES) {
  const doc = await PDFDocument.create()
  doc.setTitle(`INVOICE ${inv.number}`)
  doc.setCreator('agent-platform test kit')
  doc.setCreationDate(new Date('2026-12-01T00:00:00Z'))
  doc.setModificationDate(new Date('2026-12-01T00:00:00Z'))
  const page = doc.addPage([595.28, 841.89]) // A4
  const reg = await doc.embedFont(StandardFonts.Helvetica)
  const bold = await doc.embedFont(StandardFonts.HelveticaBold)
  const text = (s: string, y: number, size: number, b = false) => page.drawText(s, { x: 56, y, size, font: b ? bold : reg, color: rgb(0.1, 0.1, 0.1) })

  text(`INVOICE ${inv.number}`, 790, 18, true)
  text(`Vendor: ${inv.vendor}`, 757, 11)
  text(`PO: ${inv.po}`, 737, 11)
  text(`Date: ${inv.date}`, 717, 11)
  text('Bill to: Accounts Payable, Company Ltd, ap@company.example', 697, 11)
  inv.lines.forEach((l, i) => text(`Line: ${l}`, 667 - 20 * i, 11))
  const totalY = 667 - 20 * (inv.lines.length - 1) - 26
  text(`Total: ${inv.total}`, totalY, 12, true)
  text('Payment terms: 30 days. Currency: USD.', totalY - 41, 9)

  writeFileSync(join(dir, inv.file), await doc.save({ useObjectStreams: false }))
  console.log(`wrote ${inv.file}`)
}
