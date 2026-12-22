import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { CrmCheck, LeadFields, Scoring } from './schemas.ts'

/** Scores a lead against your ideal customer. The model judges; this box checks the label agrees with the score and asks again if not. */
export default defineComponent({
  kind: 'agent',
  name: 'agents/score-lead',
  description: 'Scores a lead from 0 to 100 against the ideal customer, labels it hot, warm or cold, and says why.',
  config: z.object({
    model: z.string(),
    prompt: z.string().default('score-lead.main'),
    tries: z.number().int().min(1).default(3),
    timeout: z.number().default(120),
    /** Plain words: who is a good customer for you. */
    icp: z.string().default('Companies with 10 or more people and a real budget who want a demo or a quote soon.'),
    hotFrom: z.number().int().default(70),
    warmFrom: z.number().int().default(40),
  }),
  prompts: ['score-lead.main'],
  input: z.object({ lead: LeadFields, crm: CrmCheck }),
  output: Scoring,
  async run({ input, config, ctx }) {
    const p = await ctx.prompt(config.prompt, { icp: config.icp, lead: input.lead, crm: input.crm, hotFrom: config.hotFrom, warmFrom: config.warmFrom })
    const hint = ctx.feedback.length ? `\n\nYour earlier answer was rejected: ${ctx.feedback.join(' | ')}\nFix exactly that.` : ''
    const res = await ctx.model.generate({ model: config.model, prompt: p.text + hint, meta: { promptKey: config.prompt }, schema: z.toJSONSchema(Scoring, { io: 'input' }) })
    const s = Scoring.parse(res.json)
    const want = s.score >= config.hotFrom ? 'hot' : s.score >= config.warmFrom ? 'warm' : 'cold'
    if (s.fit !== want) throw new Error(`a score of ${s.score} is ${want}, not ${s.fit} (hot from ${config.hotFrom}, warm from ${config.warmFrom}); fix the label or the score`)
    return s
  },
})
