import { z } from 'zod'

/** What `agents/extract-fields` gives for a letter. */
export const ReadLetter = z.object({
  fields: z.record(z.string(), z.any()),
  missing: z.array(z.string()),
  quotes: z.record(z.string(), z.any()).optional(),
  doubts: z.array(z.object({ field: z.string(), value: z.any(), quote: z.string(), why: z.string() })).optional(),
})

/** What code made of it. Nothing in here is a judgement: names, days and the letter's own sentences. */
export const Checked = z.object({
  patients: z.array(z.string()),
  birthDates: z.array(z.string()),
  practice: z.string(),
  question: z.string(),
  /** Whole sentences of the letter about how soon. Empty when it says nothing. */
  priorityWords: z.array(z.string()),
  /** What can be asked by email, in the words of the email. */
  ask: z.array(z.string()),
  askCount: z.number(),
  /** Says which letter is meant, without the patient. */
  which: z.string(),
  ours: z.string(),
  /** What a person has to look at in the letter itself. */
  notes: z.array(z.string()),
})
export type Checked = z.infer<typeof Checked>

/** The line for the referral list. The queue and the priority start empty: only a person fills them in. */
export const Entry = z.object({
  file: z.string(),
  document: z.string(),
  patient: z.string(),
  birthDate: z.string(),
  practice: z.string(),
  question: z.string(),
  letterSaysHowSoon: z.array(z.string()),
  reply: z.string(),
  open: z.array(z.string()),
  queue: z.string(),
  priority: z.string(),
})

export const Message = z.object({ to: z.string(), subject: z.string(), text: z.string() })

const TITLES = /^(mr|mrs|ms|miss|mx|dr|prof|sir)$/
export const words = (name: string) => name.toLowerCase().normalize('NFC').split(/[^\p{L}\p{N}'-]+/u).filter((w) => w && !TITLES.test(w))

/** "Mr T. Kelde" and "Kelde, Tomas" are one person. Two different full names never are. */
export function sameName(a: string, b: string): boolean {
  const [short, long] = [words(a), words(b)].sort((x, y) => x.length - y.length) as [string[], string[]]
  const left = [...long]
  return short.length > 0 && short.every((w) => {
    const i = left.findIndex((l) => l === w || (Math.min(l.length, w.length) === 1 && l[0] === w[0]))
    if (i >= 0) left.splice(i, 1)
    return i >= 0
  })
}

/** Each person once, by the fullest way the name is written. */
export function people(names: string[]): string[] {
  const out: string[] = []
  for (const n of [...names].sort((a, b) => words(b).length - words(a).length)) if (words(n).length && !out.some((o) => sameName(o, n))) out.push(n)
  return names.filter((n, i) => out.includes(n) && names.indexOf(n) === i)
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
/** 1961-05-03 as 3 May 1961. */
export function spoken(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  return `${d} ${MONTHS[m! - 1]} ${y}`
}
const day = (y: number, m: number, d: number): string | undefined => {
  const at = new Date(Date.UTC(y, m - 1, d))
  return at.getUTCFullYear() === y && at.getUTCMonth() === m - 1 && at.getUTCDate() === d ? at.toISOString().slice(0, 10) : undefined
}
/**
 * The days that a written date can mean. "3 May 1961" and "03.05.1961" are one day. "03/05/1961" is two, and so is a year
 * with two digits where both centuries are in the past. Empty when the words are no day of the calendar.
 */
export function readings(words: string): string[] {
  const t = words.trim().toLowerCase().replace(/\s+/g, ' ')
  const today = new Date().toISOString().slice(0, 10)
  // a year with two digits is only a guess at the century, and nobody in a letter is born after today
  const years = (y: string) => (y.length === 4 ? [Number(y)] : [1900 + Number(y), 2000 + Number(y)].filter((x) => `${x}` <= today.slice(0, 4)))
  const month = (name: string) => MONTHS.findIndex((m) => name.length >= 3 && m.toLowerCase().startsWith(name)) + 1
  let found: (string | undefined)[] = []
  let m: RegExpExecArray | null
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t))) found = [day(+m[1]!, +m[2]!, +m[3]!)]
  else if ((m = /^(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})$/.exec(t))) found = years(m[3]!).map((y) => day(y, +m![2]!, +m![1]!))
  else if ((m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})$/.exec(t))) found = years(m[3]!).flatMap((y) => [day(y, +m![2]!, +m![1]!), day(y, +m![1]!, +m![2]!)])
  else if ((m = /^(\d{1,2})(?:st|nd|rd|th)?(?: of)? ([a-z]{3,9})\.?,? (\d{4}|\d{2})$/.exec(t))) found = years(m[3]!).map((y) => day(y, month(m![2]!), +m![1]!))
  else if ((m = /^([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})$/.exec(t))) found = [day(+m[3]!, month(m[1]!), +m[2]!)]
  return [...new Set(found.filter((d): d is string => !!d))]
}

const WRITTEN = String.raw`(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[./-]\d{1,2}[./-](?:\d{4}|\d{2})(?!\d)|\d{1,2}(?:st|nd|rd|th)?(?: of)? [A-Za-z]{3,9}\.?,? (?:\d{4}|\d{2})(?!\d)|[A-Za-z]{3,9}\.? \d{1,2}(?:st|nd|rd|th)?,? \d{4})`
export type Written = { words: string; days: string[] }
const found = (text: string, re: RegExp): Written[] => [...text.replace(/\s+/g, ' ').matchAll(re)].map((m) => ({ words: m[1]!, days: readings(m[1]!) })).filter((w) => w.days.length)
/** Every date that is written in a text, with the days it can mean. */
export const datesIn = (text: string): Written[] => found(text, new RegExp(String.raw`(?<![\d/.-])${WRITTEN}`, 'g'))
/** The dates that stand right after "born", "DOB" or "date of birth". Other ways to say whose birthday it is are not known here. */
export const birthDatesIn = (text: string): Written[] => found(text, new RegExp(String.raw`\b(?:date of birth|birth ?date|d\.?o\.?b\.?|born)(?: \((?:dob|d\.o\.b\.?)\))?\s*[:.]?\s*(?:is |was |on |of )?${WRITTEN}`, 'gi'))

const NOT_A_NAME = new Set(['referral', 'letter', 'appointment', 'your', 'our', 'my', 'the', 'clinic', 'request', 'urgent', 'routine', 'follow', 'review', 'report', 'results', 'result', 'discharge', 'summary', 'assessment', 'surgery', 'practice', 'hospital', 'patient', 'telephone', 'fax', 'page', 'pain', 'new', 'second', 'opinion'])
/**
 * The lines of a letter that say who it is about: "Re: Owen Strake, date of birth ...", "Patient: Strake, Owen" and
 * "Re: Mrs Strake". Only a line whose first part looks like a name is taken, so "Re: your letter of 3 May" is not a patient:
 * a first name and a family name in either order, or a title and a family name, each with a capital letter.
 */
export function patientLines(text: string): { re: boolean; name: string; line: string }[] {
  const out: { re: boolean; name: string; line: string }[] = []
  for (const m of text.matchAll(/^[ \t]*(re|patient(?: name)?|name of (?:the )?patient)[ \t]*:[ \t]*(.+)$/gim)) {
    const rest = m[2]!.split(/[(;]| - | date of birth\b| dob\b| d\.o\.b| born\b| nhs\b/i)[0]!.trim()
    // "Strake, Owen" is one name with the family name first. Any other comma ends the name
    const familyFirst = /^(\p{Lu}[\p{L}'’-]+),\s*(\p{Lu}[\p{L}'’-]*\.?(?: \p{Lu}[\p{L}'’-]*\.?)?)\s*(?:,|$)/u.exec(rest)
    const name = familyFirst ? `${familyFirst[1]}, ${familyFirst[2]}` : rest.split(',')[0]!.trim()
    const all = name.split(/[\s,]+/).filter(Boolean)
    const parts = all.filter((w, i) => !(i === 0 && TITLES.test(w.toLowerCase().replace(/\.$/, ''))))
    const looksLikeOne = parts.length >= (parts.length < all.length ? 1 : 2) && parts.length <= 4 && parts.every((w) => /^\p{Lu}[\p{L}'’-]*\.?$/u.test(w)) && !parts.some((w) => NOT_A_NAME.has(w.toLowerCase()))
    if (looksLikeOne) out.push({ re: m[1]!.toLowerCase() === 're', name, line: m[0]!.replace(/\s+/g, ' ').trim() })
  }
  return out
}

/** The ways people write a day, to find it in a text. */
export function writings(iso: string): RegExp[] {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number]
  const month = `${MONTHS[m - 1]!.slice(0, 3)}[a-z]*\\.?`
  const n = (x: number) => `0?${x}`
  const year = `(?:${y}|'?${String(y).slice(2)})`
  return [
    new RegExp(`\\b${y}-${n(m)}-${n(d)}\\b`),
    new RegExp(`\\b${n(d)}[./ -]${n(m)}[./ -]${year}\\b`),
    new RegExp(`\\b${n(m)}[./ -]${n(d)}[./ -]${year}\\b`),
    new RegExp(`\\b${n(d)}(?:st|nd|rd|th)?(?: of)? ${month},? ${year}\\b`, 'i'),
    new RegExp(`\\b${month} ${n(d)}(?:st|nd|rd|th)?,? ${year}\\b`, 'i'),
  ]
}

/**
 * What a text holds of these people: the full name, the first name with the initial of the family name, the family name, or one
 * of these days. The family name counts as it is written in the letter and in capitals. In another case it can be an ordinary
 * word, such as "page" for Mrs Page: then it passes only where `own`, the office's own fixed text, has that word too.
 */
export function foundOfPatient(text: string, patients: string[], birthDates: string[], own = ''): string[] {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const whole = (w: string, flags: string) => new RegExp(`(?<![\\p{L}\\p{N}])${w}(?![\\p{L}\\p{N}])`, flags)
  const flat = text.replace(/\s+/g, ' ')
  const found: string[] = []
  const take = (re: RegExp) => {
    const m = re.exec(flat)
    if (m) found.push(m[0])
    return !!m
  }
  for (const p of patients) {
    const parts = p.replace(/^([^,]+),\s*(.+)$/, '$2 $1').split(/\s+/).filter((w) => !TITLES.test(w.toLowerCase().replace(/\.$/, '')))
    const family = parts.at(-1)
    if (!family) continue
    if (take(whole(parts.map(escape).join(' '), 'iu'))) continue
    if (parts.length > 1 && take(whole(`${escape(parts[0]!)} ${escape(family[0]!)}\\.?`, 'iu'))) continue
    if (family.length < 3) continue
    if (take(whole(escape(family), 'u')) || take(whole(escape(family.toUpperCase()), 'u'))) continue
    const anyCase = whole(escape(family), 'iu')
    if (!anyCase.test(own.replace(/\s+/g, ' '))) take(anyCase)
  }
  for (const d of birthDates) writings(d).some(take)
  return found
}

/** Whether a text names one of these people or holds one of these days. See `foundOfPatient`. */
export const namesPatient = (text: string, patients: string[], birthDates: string[], own = ''): boolean => foundOfPatient(text, patients, birthDates, own).length > 0
