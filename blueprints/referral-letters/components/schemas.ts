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
/** The ways people write a day, to find it in a text. */
export function writings(iso: string): RegExp[] {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number]
  const month = `${MONTHS[m - 1]!.slice(0, 3)}[a-z]*\\.?`
  const n = (x: number) => `0?${x}`
  const year = `(?:${y}|${String(y).slice(2)})`
  return [
    new RegExp(`\\b${y}-${n(m)}-${n(d)}\\b`),
    new RegExp(`\\b${n(d)}[./ -]${n(m)}[./ -]${year}\\b`),
    new RegExp(`\\b${n(m)}[./ -]${n(d)}[./ -]${year}\\b`),
    new RegExp(`\\b${n(d)}(?:st|nd|rd|th)?(?: of)? ${month},? ${y}\\b`, 'i'),
    new RegExp(`\\b${month} ${n(d)}(?:st|nd|rd|th)?,? ${y}\\b`, 'i'),
  ]
}

/** Whether a text names one of these people, by the full name or the family name, or holds one of these days. */
export function namesPatient(text: string, patients: string[], birthDates: string[]): boolean {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const whole = (w: string, flags: string) => new RegExp(`(?<![\\p{L}\\p{N}])${w}(?![\\p{L}\\p{N}])`, flags)
  const flat = text.replace(/\s+/g, ' ')
  return patients.some((p) => {
    const parts = p.replace(/^([^,]+),\s*(.+)$/, '$2 $1').split(/\s+/).filter((w) => !TITLES.test(w.toLowerCase().replace(/\.$/, '')))
    const family = parts.at(-1)
    return !!family && (whole(parts.map(escape).join(' '), 'iu').test(flat) || (family.length > 2 && whole(escape(family), 'u').test(flat)))
  }) || birthDates.some((d) => writings(d).some((r) => r.test(flat)))
}
