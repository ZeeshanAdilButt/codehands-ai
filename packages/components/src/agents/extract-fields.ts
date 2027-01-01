import { z } from 'zod'
import { modelRequestTarget, modelSpecSchema, quoteInText } from '@ap/core'
import { defineComponent } from '../define.ts'
import { numberFrom } from '../text.ts'

const FieldSpec = z.object({
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/, 'is one word, such as effectiveDate').meta({ title: 'Name' }),
  /** What the field is called in the document, so the model knows what to look for. */
  label: z.string().optional().meta({ title: 'What to look for' }),
  type: z.enum(['string', 'number', 'date', 'boolean']).default('string').meta({ title: 'Type' }),
  /** The document can give several values, such as the names of all owners. The field is then a list. */
  list: z.boolean().default(false).meta({ title: 'Several values' }),
  required: z.boolean().default(true).meta({ title: 'Required' }),
})
type FieldSpec = z.infer<typeof FieldSpec>

const Doubt = z.object({ field: z.string(), value: z.any(), quote: z.string(), why: z.string() })
const Extraction = z.object({
  docType: z.string(),
  fields: z.record(z.string(), z.any()),
  /** Required fields the document did not give us, or of which a value was left out. */
  missing: z.array(z.string()),
  missingCount: z.number(),
  confidence: z.number().min(0).max(1),
  /** With `quotes`: for each field the words it was read from, a list of them for a list. */
  quotes: z.record(z.string(), z.any()).optional(),
  /** With `quotes` or a list: values that were left out of `fields`, and why, for the person who looks at it. */
  doubts: z.array(Doubt).optional(),
  doubtCount: z.number().optional(),
})
const WithDoubts = Extraction.required({ quotes: true, doubts: true, doubtCount: true })

/** Turns one value the model gave into the type the field wants, or undefined when it cannot. */
function coerce(spec: FieldSpec, v: unknown, strict: boolean): unknown {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return undefined
  switch (spec.type) {
    case 'number': {
      // the first version reads "12,50" as 1250 and "n/a" as 0. Workflows that use neither quotes nor lists keep that
      const n = typeof v === 'number' ? v : strict ? numberFrom(String(v), '.') : Number(String(v).replace(/[^\d.-]/g, ''))
      return Number.isFinite(n) ? n : undefined
    }
    case 'boolean': {
      if (typeof v === 'boolean') return v
      const s = String(v).trim().toLowerCase()
      return ['yes', 'true', 'y'].includes(s) ? true : ['no', 'false', 'n'].includes(s) ? false : undefined
    }
    case 'date': {
      const s = String(v).trim()
      return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) ? s : undefined
    }
    default:
      return String(v).trim()
  }
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
/**
 * The days that the dates written in a few words can mean, as 2019-05-03. "03/05/2019" gives two days, and a year with two
 * digits gives both centuries. Empty when code cannot work a day out of the words, as for "last spring".
 */
function daysIn(words: string): string[] {
  const t = words.toLowerCase().replace(/\s+/g, ' ')
  const out = new Set<string>()
  const add = (y: number, m: number, d: number) => {
    const at = new Date(Date.UTC(y, m - 1, d))
    if (m >= 1 && at.getUTCFullYear() === y && at.getUTCMonth() === m - 1 && at.getUTCDate() === d) out.add(at.toISOString().slice(0, 10))
  }
  const years = (y: string) => (y.length === 4 ? [Number(y)] : [1900 + Number(y), 2000 + Number(y)])
  const month = (name: string) => MONTHS.findIndex((m) => m.startsWith(name)) + 1
  for (const m of t.matchAll(/(?<![\d/.-])(\d{4})-(\d{1,2})-(\d{1,2})(?![\d/.-])/g)) add(+m[1]!, +m[2]!, +m[3]!)
  for (const m of t.matchAll(/(?<![\d/.-])(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})(?![\d/-])/g)) for (const y of years(m[3]!)) add(y, +m[2]!, +m[1]!)
  for (const m of t.matchAll(/(?<![\d/.-])(\d{1,2})([/-])(\d{1,2})\2(\d{4}|\d{2})(?![\d/.-])/g)) {
    for (const y of years(m[4]!)) {
      add(y, +m[3]!, +m[1]!)
      add(y, +m[1]!, +m[3]!)
    }
  }
  for (const m of t.matchAll(/(?<!\d)(\d{1,2})(?:st|nd|rd|th)?(?: of)? ([a-z]{3,9})\.?,? (\d{4}|\d{2})(?!\d)/g)) for (const y of years(m[3]!)) add(y, month(m[2]!), +m[1]!)
  for (const m of t.matchAll(/\b([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})(?!\d)/g)) add(+m[3]!, month(m[1]!), +m[2]!)
  return [...out]
}
/** With `quotes`: a date that is another day than every date in the words it was read from. Words that give no day are not judged. */
function otherDay(value: unknown, quote: string): string | undefined {
  const days = daysIn(quote)
  return days.length && !days.includes(String(value)) ? `the words it was read from give another day: ${days.join(' or ')}` : undefined
}

const LISTS = 'A field with "list": true can have several values. Give a list with one entry for each, in the order of the document, and an empty list when there are none.'
const QUOTES =
  'Give "quotes" too: for each field with a value, the words of the document it was read from, copied exactly as they are written, with the whole number, date or name in them. ' +
  'For a list give a list of quotes, one for each value in the same order. A value without words in the document is null, not a guess.'

const listOf = (v: unknown): unknown[] => (v === null || v === undefined ? [] : Array.isArray(v) ? v : [v])
const shape = (fields: FieldSpec[], one: object) => ({ type: 'object', properties: Object.fromEntries(fields.map((f) => [f.name, f.list ? { type: 'array', items: one } : one])) })

/** More than the first version of this box did: it is asked and answered differently only then, so older workflows and their records stay the same. */
const asksMore = (c: { quotes?: boolean; fields?: { list?: boolean }[] }) => !!c.quotes || !!c.fields?.some((f) => f.list)

/**
 * Reads named fields out of a document's text. Missing required fields make the model look again, with the names
 * in the feedback. On the last try it returns what it has and lists what is missing, so a person can fill the gaps.
 * With `quotes`, a value only counts when the words it was read from are in the text. That shows that the words are there,
 * not that they mean what the value says. Only for a date does code compare the two: where it can work a day out of the
 * words, a value that is another day is not taken. A date that can be read in two ways, such as 03/05/2019, passes as either.
 */
export default defineComponent({
  kind: 'agent',
  name: 'agents/extract-fields',
  description: 'Takes named fields out of a text, each with a type, and lists in `missing` the required ones it did not find. `fields` is a list of { name, label, type: string | number | date | boolean, list, required }; `list: true` takes several values. With `quotes: true` each value comes with the words it was read from, and one whose words are not in the text is left out of `fields` and put in `doubts` with the reason. So is a date that is another day than its words give.',
  config: z.object({
    model: modelSpecSchema,
    prompt: z.string().default('extract-fields.main'),
    docType: z.string().meta({ title: 'Kind of document' }),
    fields: z.array(FieldSpec).min(1).meta({ title: 'Fields to take out' }),
    quotes: z.boolean().default(false).meta({ title: 'Each value must come with its words from the text' }),
    tries: z.number().int().min(1).default(2),
    timeout: z.number().default(120),
  }),
  prompts: ['extract-fields.main'],
  input: z.object({ text: z.string(), filename: z.string().optional() }),
  output: Extraction,
  outputs: ({ config }) => (asksMore(config) ? WithDoubts : undefined),
  async run({ input, config, ctx }) {
    const more = asksMore(config)
    // `list` is only shown to the model where it is used
    const asked = config.fields.map(({ list, ...f }) => (list ? { ...f, list } : f))
    const p = await ctx.prompt(config.prompt, { docType: config.docType, fields: asked, text: input.text, filename: input.filename ?? '' })
    const hint = ctx.feedback.length ? `\n\nYour earlier answer was rejected: ${ctx.feedback.join(' | ')}\nLook again.` : ''
    const res = await ctx.model.generate({
      ...modelRequestTarget(config.model),
      ...(more ? { system: [...(config.fields.some((f) => f.list) ? [LISTS] : []), ...(config.quotes ? [QUOTES] : [])].join('\n') } : {}),
      prompt: p.text + hint,
      meta: { promptKey: config.prompt },
      schema: more
        ? { type: 'object', properties: { fields: shape(config.fields, {}), ...(config.quotes ? { quotes: shape(config.fields, { type: ['string', 'null'] }) } : {}), confidence: { type: 'number' } }, required: config.quotes ? ['fields', 'quotes'] : ['fields'] }
        : { type: 'object', properties: { fields: { type: 'object' }, confidence: { type: 'number' } }, required: ['fields'] },
    })
    const raw = (res.json ?? {}) as { fields?: Record<string, unknown>; quotes?: Record<string, unknown>; confidence?: number }
    const fields: Record<string, unknown> = {}
    const quotes: Record<string, unknown> = {}
    const missing: string[] = []
    const doubts: z.infer<typeof Doubt>[] = []
    for (const spec of config.fields) {
      const given = spec.list ? listOf(raw.fields?.[spec.name]) : [raw.fields?.[spec.name]]
      const words = listOf(raw.quotes?.[spec.name])
      const kept: { value: unknown; quote: string }[] = []
      const before = doubts.length
      for (const [i, v] of given.entries()) {
        const value = coerce(spec, v, more)
        const quote = typeof words[i] === 'string' ? (words[i] as string).trim() : ''
        if (value === undefined && (!more || v === null || v === undefined || v === '')) continue
        const why = value === undefined ? `this is not a ${spec.type}`
          : !config.quotes ? undefined
          : !quote ? 'it came without the words it was read from'
          : !quoteInText(quote, input.text) ? 'the words it was read from are not in the text'
          : spec.type === 'date' ? otherDay(value, quote) : undefined
        if (why) doubts.push({ field: spec.name, value: v, quote, why })
        else kept.push({ value, quote })
      }
      fields[spec.name] = spec.list ? kept.map((k) => k.value) : kept[0]?.value ?? null
      if (config.quotes) quotes[spec.name] = spec.list ? kept.map((k) => k.quote) : kept[0]?.quote ?? null
      // a list that lost an entry is not complete, so a rule on `missingCount` stops it
      if (spec.required && (!kept.length || doubts.length > before)) missing.push(spec.name)
    }
    if ((missing.length || doubts.length) && ctx.attempt < config.tries) {
      throw new Error([
        ...doubts.map((d) => `${d.field}: ${JSON.stringify(d.value)} was not taken, ${d.why}${d.quote ? ` ("${d.quote.slice(0, 200)}")` : ''}`),
        ...(missing.length ? [`these required fields were not found or not valid: ${missing.join(', ')}; they may be in a table, a footer or written differently`] : []),
      ].join('; '))
    }
    const confidence = Math.max(0, Math.min(1, typeof raw.confidence === 'number' ? raw.confidence : 0.5))
    return { docType: config.docType, fields, missing, missingCount: missing.length, confidence, ...(more ? { quotes, doubts, doubtCount: doubts.length } : {}) }
  },
})
