import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { Triage } from './schemas.ts'

/** Sorts a support message: what it is about, how urgent, how the customer feels, and a one-line summary. */
export default defineComponent({
  kind: 'agent',
  name: 'agents/triage-ticket',
  description: 'Gives a support message a category, a priority, a sentiment and a one-line summary.',
  config: z.object({ model: z.string(), prompt: z.string().default('triage-ticket.main'), tries: z.number().int().min(1).default(2), timeout: z.number().default(120) }),
  prompts: ['triage-ticket.main'],
  input: z.object({ subject: z.string(), body: z.string() }),
  output: Triage,
  async run({ input, config, ctx }) {
    const p = await ctx.prompt(config.prompt, { subject: input.subject, body: input.body })
    const hint = ctx.feedback.length ? `\n\nEarlier tries failed: ${ctx.feedback.join(' | ')}` : ''
    const res = await ctx.model.generate({ model: config.model, prompt: p.text + hint, meta: { promptKey: config.prompt }, schema: z.toJSONSchema(Triage, { io: 'input' }) })
    return Triage.parse(res.json)
  },
})
