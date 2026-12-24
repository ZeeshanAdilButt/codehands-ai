import { z } from 'zod'
import { modelRequestTarget, modelSpecSchema } from '@ap/core'
import { defineComponent } from '@ap/components'
import { ReadList } from './schemas.ts'

/** Reads one packing list of a supplier. As with orders, it copies and does not work anything out. */
export default defineComponent({
  kind: 'agent',
  name: 'agents/read-packing-list',
  description: 'Copies the list number, our order number and the lines from a supplier\'s packing list, as they are written.',
  config: z.object({
    model: modelSpecSchema,
    prompt: z.string().default('read-packing-list.main'),
    tries: z.number().int().min(1).default(2),
    timeout: z.number().default(120),
  }),
  prompts: ['read-packing-list.main'],
  input: z.object({ text: z.string(), subject: z.string().default('') }),
  output: ReadList,
  async run({ input, config, ctx }) {
    const p = await ctx.prompt(config.prompt, { text: input.text, subject: input.subject })
    const again = ctx.feedback.length ? `\n\nYour earlier answer was not accepted: ${ctx.feedback.join(' | ')}` : ''
    const answer = await ctx.model.generate({
      ...modelRequestTarget(config.model),
      prompt: p.text + again,
      meta: { promptKey: config.prompt },
      schema: z.toJSONSchema(ReadList, { io: 'input' }),
    })
    return answer.json as z.infer<typeof ReadList>
  },
})
