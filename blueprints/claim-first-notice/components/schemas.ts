import { z } from 'zod'

/** What `agents/extract-fields` gives for a notice. */
export const ReadNotice = z.object({
  fields: z.record(z.string(), z.any()),
  missing: z.array(z.string()),
  quotes: z.record(z.string(), z.any()).optional(),
  doubts: z.array(z.object({ field: z.string(), value: z.any(), quote: z.string(), why: z.string() })).optional(),
})

/** What the customer reports, with the words it comes from. Nothing in here says what it is worth or who is right. */
export const Facts = z.object({
  policyNumber: z.string(),
  /** 2026-09-11, or empty when nobody can tell the day for certain. */
  lossDate: z.string(),
  /** How the day was found, for people to check. */
  lossDay: z.string(),
  place: z.string(),
  whatHappened: z.string(),
  reportedBy: z.string(),
  /** Sentences about somebody who may be hurt. */
  hurt: z.array(z.string()),
  /** Plain sentences that say nobody is hurt. Empty with an empty `hurt` means that no words about it were found, not that there are none. */
  nobodyHurt: z.array(z.string()),
  /** Sentences in which the customer says what somebody promised, or tells us what to do. */
  customerSays: z.array(z.string()),
  sources: z.record(z.string(), z.string()),
  /** Why a person has to look at it. */
  reasons: z.array(z.string()),
  reasonCount: z.number(),
})
export type Facts = z.infer<typeof Facts>

export const PolicyFacts = z.object({
  known: z.boolean(),
  /** Empty when the day or the policy is not known. */
  inForce: z.boolean().nullable(),
  fitsKind: z.boolean().nullable(),
  sameName: z.boolean().nullable(),
  /** The same in sentences. */
  facts: z.array(z.string()),
  reasons: z.array(z.string()),
  /** The first and the last day of the policy, so the day of the loss can be compared again when a person corrects it. */
  starts: z.string().nullish(),
  ends: z.string().nullish(),
})

/** The claim file. A person can change every field of it. */
export const Page = z.object({
  policyNumber: z.string(),
  lossDate: z.string(),
  lossDay: z.string(),
  kind: z.string(),
  place: z.string(),
  whatHappened: z.string(),
  reportedBy: z.string(),
  from: z.string(),
  hurt: z.array(z.string()),
  customerSays: z.array(z.string()),
  policy: z.array(z.string()),
  details: z.record(z.string(), z.any()),
  stillNeeded: z.array(z.string()),
  openPoints: z.array(z.string()),
  files: z.array(z.string()),
  sources: z.record(z.string(), z.string()),
})

const DAY = 86_400_000
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const WEEK = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const NUMBERS: Record<string, number> = { a: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 }
const at = (iso: string) => new Date(`${iso}T00:00:00Z`)
const iso = (d: Date) => d.toISOString().slice(0, 10)
const before = (day: string, days: number) => iso(new Date(at(day).getTime() - days * DAY))
/** 2026-09-11 as Friday 11 September 2026. */
export const spoken = (day: string) => at(day).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).replace(',', '')
export const daysBetween = (a: string, b: string) => Math.round((at(b).getTime() - at(a).getTime()) / DAY)

const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`
/** Whether a policy was in force on a day, and the sentence that says so. It states the days and nothing about the claim. */
export function onTheDay(lossDate: string, starts: string, ends?: string | null): { inForce: boolean; fact: string } {
  const inForce = lossDate >= starts && (!ends || lossDate <= ends)
  const fact = lossDate < starts ? `The day of the loss is ${days(daysBetween(lossDate, starts))} before the policy began`
    : inForce ? 'The policy was in force on the day of the loss' : `The day of the loss is ${days(daysBetween(ends!, lossDate))} after the policy ended`
  return { inForce, fact }
}
/** A sentence that `onTheDay` wrote. */
export const ABOUT_THE_DAY = /^The day of the loss is \d+ days? (before the policy began|after the policy ended)$|^The policy was in force on the day of the loss$/
/** 2026-09-11 and a day of the calendar. */
export const isDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && real(+s.slice(0, 4), +s.slice(5, 7), +s.slice(8)) === s

/** Undefined for a day that is not in the calendar, such as 31 September. */
function real(y: number, m: number, d: number): string | undefined {
  const day = new Date(Date.UTC(y, m - 1, d))
  return day.getUTCMonth() === m - 1 && day.getUTCDate() === d ? iso(day) : undefined
}

/** Words of somebody who is not sure, or who means a stretch of time. */
const UNSURE = /\b(around|about|roughly|approximately|maybe|perhaps|probably|possibly|or|between|since|until|not sure)\b|\b\d{1,2}(st|nd|rd|th)? ?(-|to|and) ?\d{1,2}(st|nd|rd|th)?( of)? [a-z]{3}/

/** The same kind of word right before a date that the reader quoted alone: "around" 20 July, "I think it was" Friday. */
const UNSURE_BEFORE = /\b(around|about|roughly|approximately|approx|circa|maybe|perhaps|probably|possibly|or|either|between|since|until|sometime|some time|i think|i believe|i guess|might have been|may have been|could have been)\W+(?:(?:it was|was|on|the|of)\W+){0,2}$/i
/** Words elsewhere in the sentence of the date that say the writer is not sure. */
const UNSURE_SENTENCE = /\b(not (?:\w+ )?(?:sure|certain)|unsure|uncertain|(?:do not|don't|cannot|can't|can not) (?:remember|recall)|if i remember|as far as i remember|or so|or thereabouts|give or take|or (?:the day|a day|maybe|perhaps|possibly)|i (?:think|believe|guess)|might have been|may have been|could have been|roughly|approximately|probably)\b/i

/**
 * A reader can quote only the date of "around 20 July, I am not sure of the day". This looks at the sentence of the email
 * that the quoted words stand in: `before` is a word of doubt right before them, `sentence` is the sentence when the doubt
 * is elsewhere in it. Other sentences are not looked at.
 */
export function unsureAround(words: string, text: string): { before: string } | { sentence: string } | undefined {
  const flat = text.replace(/\s+/g, ' ')
  const quoted = words.replace(/\s+/g, ' ').trim()
  if (!quoted) return undefined
  let inSentence: string | undefined
  // every place the words stand in: the subject comes first in the text, and the doubt can be in the body
  for (let at = flat.toLowerCase().indexOf(quoted.toLowerCase()); at >= 0; at = flat.toLowerCase().indexOf(quoted.toLowerCase(), at + 1)) {
    const start = Math.max(0, ...['. ', '! ', '? '].map((end) => flat.lastIndexOf(end, at) + 1))
    const rest = /[.!?](?= |$)/.exec(flat.slice(at + quoted.length))
    const sentence = flat.slice(start, rest ? at + quoted.length + rest.index + 1 : flat.length).trim()
    const before = UNSURE_BEFORE.exec(flat.slice(start, at))
    if (before) return { before: before[1]!.toLowerCase() }
    if (UNSURE_SENTENCE.test(sentence)) inSentence ??= sentence
  }
  return inSentence ? { sentence: inSentence } : undefined
}

export type Day = { date: string; how: string } | { why: string }

/**
 * The day that a few words of an email mean. A model only points at the words; the counting is done here, from the day
 * the mail was sent. Words that can mean two days give no day.
 */
export function dayFrom(words: string, mailDay?: string): Day {
  const t = words.toLowerCase().replace(/\s+/g, ' ')
  const said = `"${words.trim()}"`
  const worked = (date: string): Day => ({ date, how: `${said} in an email of ${spoken(mailDay!)} was worked out as ${spoken(date)}` })
  const noMailDay = { why: `${said} can only be worked out with the date of the email, and it has none` }

  if (UNSURE.test(t)) return { why: `${said} can mean more than one day` }

  const found: (string | undefined)[] = []
  let guessedYear = false
  for (const m of t.matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g)) found.push(real(+m[1]!, +m[2]!, +m[3]!))
  for (const m of t.matchAll(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/g)) found.push(real(+m[3]!, +m[2]!, +m[1]!))
  for (const m of t.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g)) {
    const [a, b, y] = [+m[1]!, +m[2]!, +m[3]!]
    if (a <= 12 && b <= 12 && a !== b) return { why: `${said} can be ${spoken(real(y, b, a)!)} or ${spoken(real(y, a, b)!)}` }
    found.push(a > 12 ? real(y, b, a) : real(y, a, b))
  }
  const month = `(${MONTHS.map((m) => `${m.slice(0, 3)}(?:${m.slice(3)})?`).join('|')})\\b\\.?`
  const named = [
    ...[...t.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?(?: of)? ${month}(?:,? (\\d{4}))?`, 'g'))].map((m) => [m[1]!, m[2]!, m[3]] as const),
    ...[...t.matchAll(new RegExp(`\\b${month} (\\d{1,2})(?:st|nd|rd|th)?\\b(?:,? (\\d{4}))?`, 'g'))].map((m) => [m[2]!, m[1]!, m[3]] as const),
  ]
  for (const [d, name, year] of named) {
    const m = MONTHS.findIndex((x) => x.startsWith(name.slice(0, 3))) + 1
    if (year) found.push(real(+year, m, +d))
    else if (!mailDay) return noMailDay
    else {
      guessedYear = true
      const y = Number(mailDay.slice(0, 4))
      const day = real(y, m, +d)
      found.push(day && day > mailDay ? real(y - 1, m, +d) : day)
    }
  }
  const weekdays = WEEK.filter((w) => new RegExp(`\\b${w}\\b`).test(t))
  if (found.length) {
    if (found.some((d) => !d)) return { why: `${said} is not a day in the calendar` }
    const days = [...new Set(found as string[])]
    if (days.length > 1) return { why: `${said} names more than one day` }
    const date = days[0]!
    if (weekdays.length && !weekdays.includes(WEEK[at(date).getUTCDay()]!)) return { why: `${said} does not fit: that day was a ${spoken(date).split(' ')[0]}` }
    if (mailDay && date > mailDay) return { why: `${said} is after the day the email was sent` }
    return guessedYear ? worked(date) : { date, how: `${said} in the email` }
  }

  const ago = /\b(a|one|two|three|four|five|six|\d{1,2}) (day|week)s? ago\b/.exec(t)
  const spokenOf = [/\btoday\b|\bthis (morning|afternoon|evening)\b/, /\bday before yesterday\b/, /(?<!before )\byesterday\b/].findIndex((r) => r.test(t))
  if ((ago || spokenOf >= 0 || weekdays.length) && !mailDay) return noMailDay
  if (ago && !weekdays.length) return worked(before(mailDay!, (NUMBERS[ago[1]!] ?? Number(ago[1])) * (ago[2] === 'week' ? 7 : 1)))
  if (spokenOf >= 0) return worked(before(mailDay!, [0, 2, 1][spokenOf]!))
  if (weekdays.length === 1 && !ago) {
    const today = at(mailDay!).getUTCDay()
    const back = (today - WEEK.indexOf(weekdays[0]!) + 7) % 7
    // on a Thursday "last Tuesday" can be two or nine days ago, and "on Thursday" can be today. On a Monday "last Friday" is one day only
    const sameWeek = back <= (today + 6) % 7
    if (back === 0 || (/\blast\b/.test(t) && sameWeek)) return { why: `${said} in an email of ${spoken(mailDay!)} can mean more than one day` }
    if (!/\b(next|before)\b/.test(t)) return worked(before(mailDay!, back))
  }
  return { why: `nobody can tell from ${said} which day it was` }
}
