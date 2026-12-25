import { z } from 'zod'
import { modelRequestTarget, modelSpecSchema } from '@ap/core'
import { defineComponent } from '@ap/components'
import { Complaint } from './schemas.ts'

const known = (c: Complaint) => Object.fromEntries(Object.entries(c).filter(([, v]) => v !== null && v !== undefined && v !== '')) as Complaint

/** Reads a complaint, or the answer to our question. What was known before stays, unless the answer says it anew. */
export default defineComponent({
  kind: 'agent',
  name: 'agents/read-complaint',
  description: 'Copies the order number, the problem, the product and the quantity from an email. With `earlier` it adds what a reply says to what was known.',
  config: z.object({
    model: modelSpecSchema,
    prompt: z.string().default('read-complaint.main'),
    tries: z.number().int().min(1).default(2),
    timeout: z.number().default(120),
  }),
  prompts: ['read-complaint.main'],
  input: z.object({ subject: z.string(), body: z.string(), earlier: Complaint.optional() }),
  output: Complaint.extend({ missing: z.array(z.string()) }),
  async run({ input, config, ctx }) {
    const before = known(Complaint.parse(input.earlier ?? {}))
    const p = await ctx.prompt(config.prompt, {
      subject: input.subject,
      body: input.body,
      earlier: Object.keys(before).length ? `\nThis is an answer to our question. We know already: ${JSON.stringify(before)}\n` : '',
    })
    const again = ctx.feedback.length ? `\n\nYour earlier answer was not accepted: ${ctx.feedback.join(' | ')}` : ''
    const answer = await ctx.model.generate({
      ...modelRequestTarget(config.model),
      prompt: p.text + again,
      meta: { promptKey: config.prompt },
      schema: z.toJSONSchema(Complaint, { io: 'input' }),
    })
    const now: Complaint = { ...before, ...known(Complaint.parse(answer.json)) }
    // the words the customer reads in our question
    const missing = [
      ...(now.orderNumber ? [] : ['the order number']),
      ...(now.problem ? [] : ['what is wrong: missing, damaged, or something else came']),
      ...(now.code ? [] : ['the product code of the goods that were ordered']),
      ...(now.qty ? [] : ['how many are affected']),
    ]
    return { ...now, missing }
  },
})
