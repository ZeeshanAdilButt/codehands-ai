// Makes the PDF files of the claim blueprint: blueprints/claim-first-notice/fixtures/.
// Run: pnpm --dir packages/documents exec tsx scripts/make-claim-files.ts
// Every garage, person, number and price is invented.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const out = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../blueprints/claim-first-notice/fixtures')
const day = new Date('2026-09-14T09:00:00Z')

async function pdf(file: string, title: string, lines: string[], picture = false) {
  const doc = await PDFDocument.create()
  doc.setCreationDate(day)
  doc.setModificationDate(day)
  const page = doc.addPage([595, 842])
  const font = await doc.embedFont(StandardFonts.Helvetica)
  page.drawText(title, { x: 60, y: 770, size: 15, font })
  lines.forEach((line, i) => page.drawText(line, { x: 60, y: 735 - i * 18, size: 10.5, font }))
  if (picture) {
    // stands for a photo: the back of a car with a dent
    page.drawRectangle({ x: 60, y: 430, width: 360, height: 220, color: rgb(0.8, 0.84, 0.88) })
    page.drawRectangle({ x: 110, y: 480, width: 260, height: 90, color: rgb(0.45, 0.2, 0.2) })
    page.drawEllipse({ x: 300, y: 515, xScale: 38, yScale: 22, color: rgb(0.25, 0.1, 0.1) })
  }
  writeFileSync(resolve(out, file), await doc.save())
}

await pdf('repair-estimate.pdf', 'Ley Garage, estimate E-771', ['For: Dora Whitlock, TB 4417 K', '', 'Rear bumper, new and painted      640.00', 'Work, 4 hours                                   260.00', 'Total                                                900.00'])
await pdf('photos-of-the-car.pdf', 'Photos, 11 September 2026', ['The back of the car, seen from the left'], true)
console.log(`written to ${out}`)
