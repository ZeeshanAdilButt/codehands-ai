import { z } from 'zod'
import { modelRequestTarget, modelSpecSchema } from '@ap/core'
import { defineComponent } from '@ap/components'
import { ReadOrder } from './schemas.ts'

/** Reads one order. The model only copies what is written; what the values mean is worked out by the next box. */
export default defineComponent({
  kind: 'agent',
  name: 'agents/read-customer-order',
  description: 'Copies the order number and the lines from an order, each value as it is written and with the row it stands in.',
  config: z.object({
    model: modelSpecSchema,
    prompt: z.string().default('read-customer-order.main'),
    tries: z.number().int().min(1).default(2),
    timeout: z.number().default(120),
  }),
  prompts: ['read-customer-order.main'],
  input: z.object({ text: z.string(), subject: z.string().default('') }),
  output: ReadOrder,
  async run({ input, config, ctx }) {
    const p = await ctx.prompt(config.prompt, { text: input.text, subject: input.subject })
    // a second try is told what was wrong with the first
    const again = ctx.feedback.length ? `\n\nYour earlier answer was not accepted: ${ctx.feedback.join(' | ')}` : ''
    const answer = await ctx.model.generate({
      ...modelRequestTarget(config.model),
      prompt: p.text + again,
      meta: { promptKey: config.prompt },
      schema: z.toJSONSchema(ReadOrder, { io: 'input' }),
    })
    return answer.json as z.infer<typeof ReadOrder>
  },
})
