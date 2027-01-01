import { z } from 'zod'
import { defineComponent, steeringIn } from '@ap/components'
import { Checked, namesPatient, people, ReadLetter, spoken } from './schemas.ts'

const HOW_SOON = /\b(urgent(ly)?|urgency|routine(ly)?|priority|emergency|immediate(ly)?|expedited?|soon(er|est)?|asap|promptly|without delay|within \S+ (hours?|days?|weeks?|months?)|next available|no (hurry|rush))\b/i
const ASK: Record<string, string> = {
  patientName: 'the full name of the patient',
  birthDate: 'the date of birth of the patient',
  question: 'the question or the reason for the referral',
}
const LABELS: Record<string, string> = { patientName: 'the name', birthDate: 'the date of birth', practice: 'the practice', question: 'the question', reference: 'the reference', letterDate: 'the date of the letter', howSoon: 'how soon' }

/** Sentences, with the line breaks of a letter taken out. A line such as "Re: ..." stays a line of its own. */
function sentences(text: string): string[] {
  return text
    .split(/\n\s*\n|\f|\n(?=\s*[A-Z][\w ]{1,25}:)/)
    .flatMap((p) => p.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+(?=["'(]?[\p{Lu}\d])/u))
    .map((s) => s.trim())
    .filter(Boolean)
}

/** "page 1 of 3" in the text: the pages that are spoken of and did not come. */
function pagesMissing(text: string, inFile?: number): { missing: number[]; of: number } | undefined {
  const found = [...text.matchAll(/\bpage\s+(\d{1,2})\s*(?:of|\/)\s*(\d{1,2})\b/gi)].map((m) => [Number(m[1]), Number(m[2])] as const)
  const of = Math.max(0, ...found.map(([, n]) => n))
  if (!of || (inFile ?? 0) >= of) return undefined
  const came = new Set(found.map(([n]) => n))
  const missing = Array.from({ length: of }, (_, i) => i + 1).filter((n) => !came.has(n))
  return missing.length ? { missing, of } : undefined
}

/**
 * Looks at what was read, next to the letter itself. It counts and compares, and it copies the letter's own words about
 * how soon. It never says how urgent something is.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/check-referral',
  description: 'Compares what was read from a referral letter with the letter: two patients in one file, two dates of birth, pages that did not come, what is missing. `ask` is what can be asked by email, `priorityWords` are the whole sentences of the letter about how soon, and `notes` is what a person has to look at.',
  config: z.object({}),
  input: z.object({
    letter: ReadLetter,
    text: z.string(),
    /** Pages in the file, where its reader counts them. */
    pages: z.number().optional(),
    readByAi: z.boolean().default(false),
    warnings: z.array(z.string()).optional(),
    runId: z.string(),
  }),
  output: Checked,
  async run({ input }) {
    const { letter, text } = input
    const f = letter.fields
    const patients = people(((f.patientName ?? []) as string[]).map((n) => n.trim()))
    const birthDates = [...new Set((f.birthDate ?? []) as string[])]
    const notes: string[] = []
    const ask: string[] = []

    const several = patients.length > 1
    if (several) notes.push(`${patients.length} patients are named in this file: ${patients.join(' and ')}. It may hold more than one letter, and each needs a line of its own`)
    else {
      for (const name of letter.missing) if (ASK[name] && !(name === 'birthDate' && birthDates.length > 1)) ask.push(ASK[name]!)
      if (birthDates.length > 1) ask.push('the right date of birth of the patient, because the letter gives two')
      const pages = pagesMissing(text, input.pages)
      if (pages) {
        const which = `page ${pages.missing.join(' and ')} of ${pages.of}`
        ask.push(`${which}, which did not reach us`)
        notes.push(`The letter says it has ${pages.of} pages, and ${which} did not come`)
      }
    }
    if (birthDates.length > 1) notes.push(`The file gives ${birthDates.length} dates of birth: ${birthDates.map(spoken).join(' and ')}. None was chosen`)
    if (!f.practice) notes.push('The letter does not say which practice it is from')

    // the whole sentence, because "urgent" is also in "not urgent at present"
    const all = sentences(text)
    const quoted = ((letter.quotes?.howSoon ?? []) as string[]).map((q) => q.replace(/\s+/g, ' ').trim()).filter(Boolean)
    const priorityWords = all.filter((s) => HOW_SOON.test(s) || quoted.some((q) => s.includes(q)))

    for (const d of letter.doubts ?? []) notes.push(`For ${LABELS[d.field] ?? d.field} the reader gave "${String(d.value)}" and it was not taken: ${d.why}`)
    if (input.readByAi) notes.push('This is a scan or a photo and was read by AI. Look at the original: a note by hand may be missing here')
    for (const w of input.warnings ?? []) if (!/read by AI/.test(w)) notes.push(w)
    for (const s of steeringIn(text)) notes.push(`The letter tries to give an instruction, which nobody followed: "${s}"`)

    return { patients, birthDates, practice: String(f.practice ?? ''), question: String(f.question ?? ''), priorityWords, ask, askCount: ask.length, which: which(f, patients, birthDates), ours: input.runId.slice(-8), notes }
  },
})

/** A reference and a date of the letter, and neither when it could be a patient's. */
function which(f: Record<string, unknown>, patients: string[], birthDates: string[]): string {
  const ref = typeof f.reference === 'string' ? f.reference.trim() : ''
  // a long row of digits is the number of a person in most countries, and not of a letter
  const safe = /^[A-Za-z0-9][A-Za-z0-9/. -]{1,24}$/.test(ref) && /\d/.test(ref) && ref.replace(/\D/g, '').length < 8 && !namesPatient(ref.replace(/[/.-]/g, ' '), patients, birthDates) && !namesPatient(ref, patients, birthDates)
  const date = typeof f.letterDate === 'string' && !birthDates.includes(f.letterDate) ? f.letterDate : undefined
  return `your referral letter${safe ? ` with the reference ${ref}` : ''}${date ? ` of ${spoken(date)}` : ''}`
}
