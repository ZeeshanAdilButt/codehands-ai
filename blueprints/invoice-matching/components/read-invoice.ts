import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { InvoiceDraft } from './schemas.ts'

/** Reads the text of a supplier invoice. The model reads; this box checks that the lines add up to the total and asks again if not. */
export default defineComponent({
  kind: 'agent',
  name: 'agents/read-invoice',
  description: 'Reads the text of a supplier invoice into vendor, invoice number, PO number, lines and total. Rejects an answer whose lines do not add up to its total.',
  config: z.object({
    model: z.string(),
    prompt: z.string().default('read-invoice.main'),
    tries: z.number().int().min(1).default(3),
    timeout: z.number().default(120),
    /** How far the lines may be from the total before the answer is rejected (tax and rounding), as a share of the total. */
    sumTolerance: z.number().default(0.02),
  }),
  prompts: ['read-invoice.main'],
  input: z.object({ text: z.string() }),
  output: InvoiceDraft,
  async run({ input, config, ctx }) {
    const p = await ctx.prompt(config.prompt, { text: input.text })
    const hint = ctx.feedback.length ? `\n\nYour earlier answer was rejected: ${ctx.feedback.join(' | ')}\nFix exactly that.` : ''
    const res = await ctx.model.generate({ model: config.model, prompt: p.text + hint, meta: { promptKey: config.prompt }, schema: z.toJSONSchema(InvoiceDraft, { io: 'input' }) })
    const draft = InvoiceDraft.parse(res.json)
    const sum = Math.round(draft.lines.reduce((a, l) => a + l.qty * l.unitPrice, 0) * 100) / 100
    if (Math.abs(sum - draft.total) > config.sumTolerance * Math.max(1, draft.total)) {
      throw new Error(`the lines add up to ${sum} but the invoice total says ${draft.total}; read the amounts again, watch for decimal commas`)
    }
    return draft
  },
})
