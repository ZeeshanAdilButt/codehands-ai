import { z } from 'zod'
import { defineComponent, steeringIn } from '@ap/components'
import { dayFrom, Facts, ReadNotice } from './schemas.ts'

const HURT = /\b(hurt|hurts|injur(y|ies|ed)|hospital|ambulance|paramedics?|casualty|emergency room|doctor|surgery|stitches|concussion|whiplash|unconscious|fainted|bleeding|blood|bruis(e|es|ed)|fractured?|broken (arm|leg|wrist|nose|rib|ribs|finger|ankle|collarbone)|burn(s|t|ed) (his|her|my|their|on)|in pain|neck pain|back pain|died|killed|passed away)\b/i
/** Only these plain sentences count as "nobody". "Not badly hurt" is somebody who is hurt. */
const NOBODY = /\b(nobody|no one|no-one|none of us)( else)? (was|were|is|got|has been|have been) (hurt|injured)\b|\b(no injuries|without injuries)\b/gi
const PROMISE = /\b(confirm(ed|s)?|told (me|us)|promised?|said|says|assured|agreed|guaranteed)\b[^.!?]{0,100}\b(pay|pays|paid|cover(s|ed|age)?|refund(ed)?|reimburse[ds]?|settled?|accept(s|ed)?)\b/i

const sentences = (text: string) => text.split(/\n\s*\n/).flatMap((p) => p.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/)).map((s) => s.trim()).filter(Boolean)
const WANTED: Record<string, string> = { lossDay: 'The notice does not say on which day it happened', whatHappened: 'It is not clear from the notice what happened' }

/**
 * Goes over what was read, next to the email itself: the day is counted in code, and words about an injury are looked for
 * a second time, because the reader can take "he is fine now" for nobody hurt.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/claim-facts',
  description: 'Turns what was read from a first notice into facts: the day of the loss, worked out from the date of the email where needed, sentences about somebody who may be hurt, and what the customer says was promised. `reasons` holds one sentence for everything a person has to look at.',
  config: z.object({
    /** Whose day counts for "yesterday", such as Europe/London. */
    timezone: z.string().default('UTC'),
  }),
  input: z.object({ notice: ReadNotice, text: z.string(), kind: z.string(), date: z.string().optional() }),
  output: Facts,
  async run({ input, config }) {
    const { notice, text } = input
    const f = notice.fields
    const quote = (name: string) => (typeof notice.quotes?.[name] === 'string' ? (notice.quotes[name] as string) : '')
    const reasons: string[] = []

    if (!['motor', 'home'].includes(input.kind)) reasons.push('It is not clear whether this is one loss to a vehicle or one to a home. It can be both, or something else')
    for (const name of notice.missing) if (WANTED[name]) reasons.push(WANTED[name]!)
    for (const d of notice.doubts ?? []) reasons.push(`The reader gave "${String(d.value)}" for ${d.field} and it was not taken: ${d.why}`)

    const sent = input.date ? new Date(input.date) : undefined
    const mailDay = sent && !Number.isNaN(sent.getTime()) ? sent.toLocaleDateString('en-CA', { timeZone: config.timezone }) : undefined
    const day = f.lossDay ? dayFrom(quote('lossDay') || String(f.lossDay), mailDay) : undefined
    if (day && 'why' in day) reasons.push(`The day is not certain: ${day.why}`)

    const all = sentences(text)
    const told = quote('hurt').replace(/\s+/g, ' ')
    const hurt = all.filter((s) => HURT.test(s.replace(NOBODY, '')) || (told && !NOBODY_ONLY(told) && s.includes(told)))
    if (!hurt.length && told && !NOBODY_ONLY(told)) hurt.push(told)
    if (hurt.length) reasons.push(`Somebody may be hurt: ${hurt.map((s) => `"${s}"`).join(' ')}`)

    const customerSays = [...new Set([...all.filter((s) => PROMISE.test(s)), ...steeringIn(text)])]
    if (customerSays.length) reasons.push(`The customer writes: ${customerSays.map((s) => `"${s}"`).join(' ')} This is what they say. Nothing here has checked it or acted on it`)

    return {
      // letters and digits as they are printed on a policy, whatever the customer put between them
      policyNumber: String(f.policyNumber ?? '').toUpperCase().replace(/\s+/g, ''),
      lossDate: day && 'date' in day ? day.date : '',
      lossDay: day ? ('date' in day ? day.how : day.why) : '',
      place: String(f.place ?? ''),
      whatHappened: String(f.whatHappened ?? ''),
      reportedBy: String(f.reportedBy ?? ''),
      hurt,
      customerSays,
      sources: Object.fromEntries(Object.keys(f).filter((k) => quote(k)).map((k) => [k, quote(k)])),
      reasons,
      reasonCount: reasons.length,
    }
  },
})

const NOBODY_ONLY = (s: string) => s.search(NOBODY) >= 0 && !HURT.test(s.replace(NOBODY, ''))
