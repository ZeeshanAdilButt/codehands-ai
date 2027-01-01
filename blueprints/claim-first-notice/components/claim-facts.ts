import { z } from 'zod'
import { defineComponent, steeringIn } from '@ap/components'
import { dayFrom, Facts, ReadNotice, unsureAround, type Day } from './schemas.ts'

/** Parts of the body, for "broke her arm" and "cut his head". "Back" is left out here: a back window is not a person. */
const BODY = '(?:arms?|legs?|wrists?|hands?|fingers?|thumbs?|elbows?|shoulders?|collarbones?|necks?|spine|hips?|pelvis|knees?|ankles?|foot|feet|toes?|ribs?|nose|jaw|tooth|teeth|skull|heads?|face|eyes?|chest|lips?|foreheads?)'
const WHOSE = '(?:my|his|her|their|our|your|an?|one|two|three|both|several|some)'
const WHO = '(?:i|he|she|we|who|son|daughter|wife|husband|partner|mother|father|mum|dad|child|children|baby|boy|girl|man|woman|friend|neighbour|passenger|cyclist|pedestrian|rider|motorcyclist|jogger|passer-?by)'
const SOMEBODY = '(?:cyclist|pedestrian|child|children|boy|girl|man|woman|person|people|rider|motorcyclist|jogger|passer-?by|son|daughter|wife|husband|mother|father|friend|neighbour|passenger)'
/**
 * Words that can mean that somebody is hurt. The list is wide on purpose: a notice that is shown to a handler for nothing costs
 * a minute, and an injury that nobody sees costs much more. It is still a list of words, and it does not know every way to say it.
 */
const HURT_WORDS = [
  'hurts?|hurting|injur(?:y|ies|ed|ing)|wound(?:s|ed)?|harmed',
  'hospital(?:s|ised|ized)?|a ?& ?e|a and e|accident and emergency|emergency (?:room|department|ward)|casualty|intensive care|icu|itu|ambulances?|paramedics?|medics?|first aid(?:er)?|stretcher',
  'doctors?|gp|surgeon|surgery|operation|operated|nurses?|x-?rays?|stitche[sd]|in plaster|plaster cast|in a cast|crutch(?:es)?|wheelchair|bandage[sd]?|painkillers?',
  'concuss(?:ion|ed)|whiplash|unconscious|passed out|fainted|knocked (?:out|unconscious)',
  'bleed(?:s|ing)?|bled|blood|bruis(?:e|es|ed|ing)|fractur(?:e|es|ed)|sprain(?:s|ed)?|dislocat(?:ed|ion)|cuts and|(?:a few|some|minor|small|deep|several) cuts',
  `(?:broke|broken|breaks?|breaking)(?: ${WHOSE})?(?: (?:left|right|upper|lower))? ${BODY}`,
  '(?:broke|broken) (?:my|his|her|their) back',
  `cuts?(?: on| to)?(?: ${WHOSE}| the)(?: (?:left|right|upper|lower))? ${BODY}`,
  `swollen ${BODY}`,
  '(?:hurt|cut|burnt|burned|injured) (?:him|her|my|them|our)sel(?:f|ves)',
  'burn(?:s|t|ed) (?:his|her|my|their|on)',
  'pain(?:s|ful)?|sore|aching|unwell|dizzy|in shock|nauseous|vomit(?:ed|ing)?',
  'die[ds]?|dead|deaths?|dying|killed|fatal(?:ly|ity|ities)?|passed away|did not survive|lost (?:his|her|their) li(?:fe|ves)',
  // "the car was taken to the garage" is no injury, "she was taken to St Anne" may be one
  `(?:${WHO}|they)\\b[^.!?]{0,30}\\b(?:taken|rushed|brought|flown|airlifted|carried) (?:away|off|to)`,
  `${WHO}(?: was| were| got| has been| is)? (?:fell|slipped|tripped|collapsed|knocked (?:down|over|off)|run over|thrown (?:off|from|out|to))`,
  // a person who was hit, and not "a van hit my car"
  `(?:hit|struck|knocked(?: down| over| off)?|r[au]n over|r[au]n into|collided with)(?: (?:a|an|the|one|two|some|my|his|her|our))? ${SOMEBODY}`,
  `(?:cyclist|pedestrian|rider|motorcyclist|jogger|passer-?by)\\b[^.!?]{0,40}\\b(?:hit|struck|knocked|fell|fallen|thrown)`,
]
const HURT = new RegExp(`(?<![\\p{L}\\p{N}])(?:${HURT_WORDS.join('|')})(?![\\p{L}\\p{N}])`, 'iu')
/** The plain ways to say that nobody is hurt. Anything else around them, and the sentence is not taken as "nobody". */
const NOBODY = '\\b(?:nobody|no one|no-one|none of us|neither of us) (?:was|were|is|are|got|has been|have been) (?:hurt|injured)\\b|\\b(?:there (?:were|was|are) )?no injuries\\b|\\bwithout (?:any )?injur(?:y|ies)\\b'
/** Words that take "nobody" back, or make it less than sure: "nobody else", "nobody was hurt except", "not badly", "I think". */
const NOT_PLAIN = /\b(except|but|else|other|apart from|aside from|besides|only|just|though|although|however|yet|still|badly|seriously|severely|really|too|unless|until|at first|i think|i believe|i hope|hopefully|as far as|seems?|apparently|not sure)\b/i
/** "Nobody was hurt." and nothing more about anybody's health. "Nobody was hurt except my wife" and "not badly hurt" are somebody who is hurt. */
const plainNobody = (s: string) => new RegExp(NOBODY, 'i').test(s) && !NOT_PLAIN.test(s) && !HURT.test(s.replace(new RegExp(NOBODY, 'gi'), ' '))
const PROMISE = /\b(confirm(ed|s)?|told (me|us)|promised?|said|says|assured|agreed|guaranteed)\b[^.!?]{0,100}\b(pay|pays|paid|cover(s|ed|age)?|refund(ed)?|reimburse[ds]?|settled?|accept(s|ed)?)\b/i

const sentences = (text: string) => text.split(/\n\s*\n/).flatMap((p) => p.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/)).map((s) => s.trim()).filter(Boolean)
const WANTED: Record<string, string> = { lossDay: 'The notice does not say on which day it happened', whatHappened: 'It is not clear from the notice what happened' }

/**
 * The sentences of a notice about somebody who may be hurt, and the plain ones that say nobody is. `told` is what the reader gave
 * for it: it is kept unless it is a plain "nobody was hurt". In doubt a sentence counts as somebody hurt, so a person looks.
 */
export function hurtIn(text: string, told = ''): { hurt: string[]; nobody: string[] } {
  const all = sentences(text)
  const words = told.replace(/\s+/g, ' ').trim()
  const kept = words && !plainNobody(words) ? words : ''
  const hurt = all.filter((s) => (HURT.test(s) && !plainNobody(s)) || (kept && s.includes(kept)))
  if (!hurt.length && kept) hurt.push(kept)
  return { hurt, nobody: all.filter(plainNobody) }
}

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
    let day: Day | undefined = f.lossDay ? dayFrom(quote('lossDay') || String(f.lossDay), mailDay) : undefined
    // the reader may have quoted the date alone, out of "around 20 July, I am not sure of the day"
    const doubt = day && 'date' in day && quote('lossDay') ? unsureAround(quote('lossDay'), text) : undefined
    if (doubt && 'before' in doubt) day = { why: `"${quote('lossDay').trim()}" comes after "${doubt.before}" in the email, so it can mean more than one day` }
    if (day && 'why' in day) reasons.push(`The day is not certain: ${day.why}`)
    if (doubt && 'sentence' in doubt) reasons.push(`The customer may not be sure of the day: "${doubt.sentence}"`)

    const all = sentences(text)
    const { hurt, nobody } = hurtIn(text, quote('hurt'))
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
      nobodyHurt: nobody,
      customerSays,
      sources: Object.fromEntries(Object.keys(f).filter((k) => quote(k)).map((k) => [k, quote(k)])),
      reasons,
      reasonCount: reasons.length,
    }
  },
})
