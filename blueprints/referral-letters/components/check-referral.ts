import { z } from 'zod'
import { defineComponent, steeringIn } from '@ap/components'
import { birthDatesIn, Checked, datesIn, namesPatient, patientLines, people, ReadLetter, sameName, spoken } from './schemas.ts'

/** Words about how soon. The list only picks the sentences to show, and it does not know every way to say it. */
const HOW_SOON = /\b(urgent(ly)?|urgency|routine(ly)?|priority|emergency|immediate(ly)?|expedited?|soon(er|est)?|asap|promptly|at once|straight away|right away|without delay|can ?not wait|can't wait|(should|must) not wait|today|tonight|tomorrow|same day|this (week|month)|next (week|month)|within \S+ (hours?|days?|weeks?|months?)|in the next \S+ (hours?|days?|weeks?)|next available|earliest|as early as possible|no (hurry|rush)|not in a (hurry|rush)|two[- ]week[- ]wait|two[- ]week rule|2 ?ww|fast[- ]track|rapid access|red flag|suspected cancer|cancer pathway|(must|should|needs? to) be seen)\b/i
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

/** "page 1 of 3", "Pages: 1 of 3", "P. 01/03", or "1 of 3" alone on a line: the pages that are spoken of and did not come. */
function pagesMissing(text: string, inFile?: number): { missing: number[]; of: number } | undefined {
  const marks = [/\b(?:pages?|pg|p|sheets?)\b\.?:?\s*(\d{1,2})\s*(?:of|\/)\s*(\d{1,2})\b/gi, /^[ \t]*(\d{1,2})\s+of\s+(\d{1,2})[ \t]*$/gim]
  const found = marks.flatMap((re) => [...text.matchAll(re)]).map((m) => [Number(m[1]), Number(m[2])] as const)
  const of = Math.max(0, ...found.map(([, n]) => n))
  if (!of || (inFile ?? 0) >= of) return undefined
  const came = new Set(found.map(([n]) => n))
  const missing = Array.from({ length: of }, (_, i) => i + 1).filter((n) => !came.has(n))
  return missing.length ? { missing, of } : undefined
}

/**
 * Looks at what was read, next to the letter itself. It counts and compares, and it copies the letter's own words about
 * how soon. It never says how urgent something is.
 *
 * Code looks in the text itself for three things a reader can leave out: a date after "born", "DOB" or "date of birth",
 * a second line "Re:" or "Patient:" whose first words look like another name, and a second greeting or a second "page 1".
 * A second patient who is written in another way is only noticed when the reader names both.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/check-referral',
  description: 'Compares what was read from a referral letter with the letter: two patients in one file, two dates of birth, pages that did not come, what is missing. It also looks in the text itself for a date after "born", "DOB" or "date of birth" and for a second line "Re:" or "Patient:" whose first words look like another name, and adds what the reader left out. `ask` is what can be asked by email, `priorityWords` are the whole sentences of the letter about how soon, and `notes` is what a person has to look at.',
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
    const notes: string[] = []
    const ask: string[] = []
    const or = (days: string[]) => days.map(spoken).join(' or ')

    // who it is about: what the reader named, and a line of the text that names somebody else
    const named = people(((f.patientName ?? []) as string[]).map((n) => n.trim()))
    const lines = patientLines(text)
    const isNamed = (name: string) => named.some((p) => sameName(p, name))
    // "Re:" is only taken as the line for the patient when the letter uses it so for one the reader named
    const reIsPatient = lines.some((l) => l.re && isNamed(l.name))
    const others = named.length ? lines.filter((l) => (!l.re || reIsPatient) && !isNamed(l.name)) : []
    const patients = people([...named, ...others.map((l) => l.name)])
    for (const name of patients.slice(named.length)) notes.push(`The text has a line for somebody the reader did not name: "${others.find((l) => l.name === name)!.line}"`)

    // dates of birth: what the reader gave, and what stands after "born", "DOB" or "date of birth" in the text
    const read = [...new Set((f.birthDate ?? []) as string[])]
    const unread = birthDatesIn(text).filter((w) => !w.days.some((d) => read.includes(d)))
    const unreadWords = [...new Set(unread.map((w) => w.words))]
    // one date that can be read in two ways, and no other: that is one date nobody can take, and not two dates
    const alone = !read.length && unreadWords.length === 1 && unread[0]!.days.length > 1
    const birthDates = alone ? [] : [...new Set([...read, ...unread.flatMap((w) => w.days)])]
    if (unreadWords.length) notes.push(`The text gives ${unreadWords.map((w) => `"${w}"`).join(' and ')} as a date of birth, and the reader did not give it`)
    for (const w of unread) if (w.days.length > 1 && !notes.includes(`"${w.words}" can be ${or(w.days)}`)) notes.push(`"${w.words}" can be ${or(w.days)}`)
    const readFrom = (letter.quotes?.birthDate ?? []) as unknown[]
    for (const [i, d] of ((f.birthDate ?? []) as string[]).entries()) {
      const quote = typeof readFrom[i] === 'string' ? (readFrom[i] as string) : ''
      const two = datesIn(quote).find((w) => w.days.length > 1 && w.days.includes(d))
      if (two) notes.push(`The date of birth ${spoken(d)} was read from "${quote}", which can also be ${or(two.days.filter((x) => x !== d))}`)
    }

    const several = patients.length > 1
    if (several) notes.push(`${patients.length} patients are named in this file: ${patients.join(' and ')}. It may hold more than one letter, and each needs a line of its own`)
    else {
      // a date of birth that code found in the text is not asked for
      for (const name of letter.missing) if (ASK[name] && !(name === 'birthDate' && (birthDates.length || alone))) ask.push(ASK[name]!)
      // the digits stay out of the email: they are the patient's
      if (alone) ask.push('the date of birth of the patient with the month written as a word, because the one in the letter can be read in two ways')
      if (birthDates.length > 1) ask.push('the right date of birth of the patient, because the letter gives two')
      const pages = pagesMissing(text, input.pages)
      if (pages) {
        const which = `page ${pages.missing.join(' and ')} of ${pages.of}`
        ask.push(`${which}, which did not reach us`)
        notes.push(`The letter says it has ${pages.of} pages, and ${which} did not come`)
      }
    }
    if (birthDates.length > 1) notes.push(`The file gives more than one date of birth: ${birthDates.map(spoken).join(' and ')}. None was chosen`)
    if (!several) {
      const greetings = (text.match(/^[ \t]*Dear\b/gim) ?? []).length
      const firstPages = (text.match(/\bpage\s+0?1\s*(?:of|\/)\s*\d{1,2}\b/gi) ?? []).length
      const twice = greetings > 1 ? `${greetings} greetings ("Dear ...")` : firstPages > 1 ? `"page 1" ${firstPages} times` : ''
      if (twice) notes.push(`The text has ${twice}, so the file may hold more than one letter. Look whether all of it is about the same patient`)
    }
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
