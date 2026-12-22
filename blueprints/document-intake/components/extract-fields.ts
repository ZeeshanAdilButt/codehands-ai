import { z } from 'zod'
import { defineComponent } from '@ap/components'

export const FieldSpec = z.object({
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/),
  /** What the field is called in the document, so the model knows what to look for. */
  label: z.string().optional(),
  type: z.enum(['string', 'number', 'date', 'boolean']).default('string'),
  required: z.boolean().default(true),
})
export type FieldSpec = z.infer<typeof FieldSpec>

export const Extraction = z.object({
  docType: z.string(),
  fields: z.record(z.string(), z.any()),
  /** Required fields the document did not give us. */
  missing: z.array(z.string()),
  missingCount: z.number(),
  confidence: z.number().min(0).max(1),
})

/** Turns one value the model gave into the type the field wants, or undefined when it cannot. */
function coerce(spec: FieldSpec, v: unknown): unknown {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return undefined
  switch (spec.type) {
    case 'number': {
      const n = typeof v === 'number' ? v : Number(String(v).replace(/[^\d.-]/g, ''))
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

/**
 * Reads named fields out of a document's text. Missing required fields make the model look again, with the names
 * in the feedback. On the last try it returns what it has and lists what is missing, so a person can fill the gaps.
 */
export default defineComponent({
  kind: 'agent',
  name: 'agents/extract-fields',
  description: 'Extracts a list of typed fields from document text, and reports which required ones are missing.',
  config: z.object({
    model: z.string(),
    prompt: z.string().default('extract-fields.main'),
    docType: z.string(),
    fields: z.array(FieldSpec).min(1),
    tries: z.number().int().min(1).default(2),
    timeout: z.number().default(120),
  }),
  prompts: ['extract-fields.main'],
  input: z.object({ text: z.string(), filename: z.string().optional() }),
  output: Extraction,
  async run({ input, config, ctx }) {
    const p = await ctx.prompt(config.prompt, { docType: config.docType, fields: config.fields, text: input.text, filename: input.filename ?? '' })
    const hint = ctx.feedback.length ? `\n\nYour earlier answer was rejected: ${ctx.feedback.join(' | ')}\nLook again.` : ''
    const res = await ctx.model.generate({
      model: config.model,
      prompt: p.text + hint,
      meta: { promptKey: config.prompt },
      schema: { type: 'object', properties: { fields: { type: 'object' }, confidence: { type: 'number' } }, required: ['fields'] },
    })
    const raw = (res.json ?? {}) as { fields?: Record<string, unknown>; confidence?: number }
    const fields: Record<string, unknown> = {}
    const missing: string[] = []
    for (const spec of config.fields) {
      const v = coerce(spec, raw.fields?.[spec.name])
      fields[spec.name] = v ?? null
      if (v === undefined && spec.required) missing.push(spec.name)
    }
    if (missing.length && ctx.attempt < config.tries) throw new Error(`these required fields were not found or not valid: ${missing.join(', ')}; they may be in a table, a footer or written differently`)
    const confidence = Math.max(0, Math.min(1, typeof raw.confidence === 'number' ? raw.confidence : 0.5))
    return { docType: config.docType, fields, missing, missingCount: missing.length, confidence }
  },
})
