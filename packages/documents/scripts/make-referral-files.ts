// Makes the PDF letters of the referral blueprint: blueprints/referral-letters/fixtures/.
// Run: pnpm --dir packages/documents exec tsx scripts/make-referral-files.ts
// Every practice, person and number is invented.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const out = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../blueprints/referral-letters/fixtures')
const day = new Date('2026-09-14T09:00:00Z')

/** A letter with its text, or (`scan`) the picture of one: grey bars where the words are, and no text in the file. */
async function letter(file: string, lines: string[], o: { scan?: boolean; byHand?: boolean } = {}) {
  const doc = await PDFDocument.create()
  doc.setCreationDate(day)
  doc.setModificationDate(day)
  const page = doc.addPage([595, 842])
  const font = await doc.embedFont(StandardFonts.Helvetica)
  lines.forEach((line, i) => {
    const size = i === 0 ? 15 : 10.5
    const y = 842 - 70 - i * 17
    if (!line) return
    if (!o.scan) page.drawText(line, { x: 60, y, size, font })
    else line.split(' ').reduce((x, word) => {
      page.drawRectangle({ x, y, width: word.length * size * 0.5, height: size * 0.6, color: rgb(0.35, 0.35, 0.35), opacity: 0.7 })
      return x + (word.length + 1) * size * 0.5
    }, 60)
  })
  // a few strokes of a pen in the margin, which the reader of this sample does not see
  if (o.byHand) for (let i = 0; i < 6; i++) page.drawLine({ start: { x: 440 + i * 14, y: 770 }, end: { x: 448 + i * 14, y: 788 - (i % 2) * 9 }, thickness: 1.6, color: rgb(0.1, 0.15, 0.5) })
  writeFileSync(resolve(out, file), await doc.save())
}

await letter('fr-2207-complete.pdf', [
  'Fennick Road Surgery', '12 Fennick Road, Oldmere', 'Telephone 01632 960118', '',
  'Our reference: FR-2207', '12 September 2026', '', 'To the outpatient office, Tallow Bridge Clinic', '',
  'Re: Ines Farrow, date of birth 3 May 1961', '', 'Dear colleagues,', '',
  'Mrs Farrow has had pain in the left knee since March. She walks with a stick.', 'This is a routine referral.', '',
  'We ask for an appointment in your knee clinic.', '', 'Kind regards', 'Dr Hanna Pellow',
])
await letter('fr-2218-scan-with-note.pdf', [
  'Fennick Road Surgery', '12 Fennick Road, Oldmere', '', 'Our reference: FR-2218', '23 September 2026', '',
  'Re: Anselm Reed', '', 'Dear colleagues,', '', 'Mr Reed has had pain in the neck since August.', '',
  'We ask for an appointment in your back clinic.', '', 'Kind regards', 'Dr Hanna Pellow',
], { scan: true, byHand: true })
await letter('faint-fax.pdf', ['A page that came through too faint to read', 'and that nobody can make out'], { scan: true })
console.log(`written to ${out}`)
