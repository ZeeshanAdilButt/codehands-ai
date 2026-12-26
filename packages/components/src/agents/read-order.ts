import { z } from 'zod'
import { modelRequestTarget, modelSpecSchema } from '@ap/core'
import { defineComponent } from '../define.ts'
import { OrderDraft } from '../schemas.ts'

/** Reads the text of one order document into an order draft. The model reads; the harness checks the shape and retries with feedback. */
export default defineComponent({
  kind: 'agent',
  name: 'agents/read-order',
  description: 'Reads the text of an order into customer, PO number and lines.',
  config: z.object({
    model: modelSpecSchema,
    prompt: z.string().default('read-order.main'),
    tries: z.number().int().min(1).default(2),
    timeout: z.number().default(120),
    on_fail: z.enum(['stop', 'skip']).default('stop'),
  }),
  prompts: ['read-order.main'],
  input: z.object({ text: z.string(), customer: z.string().optional() }),
  output: OrderDraft,
  async run({ input, config, ctx }) {
    const p = await ctx.prompt(config.prompt, { text: input.text, customer: input.customer ?? 'unknown' })
    const hint = ctx.feedback.length ? `\n\nYour earlier answer was rejected: ${ctx.feedback.join(' | ')}\nFix exactly that.` : ''
    const res = await ctx.model.generate({
      ...modelRequestTarget(config.model),
      prompt: p.text + hint,
      meta: { promptKey: config.prompt },
      schema: z.toJSONSchema(OrderDraft, { io: 'input' }),
      // models that read the same order write different notes about it, or none
      voteOn: ['customerName', 'poNumber', 'currency', 'lines'],
    })
    return res.json as z.infer<typeof OrderDraft>
  },
})
