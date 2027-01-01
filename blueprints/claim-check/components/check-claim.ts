import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { Checked, Claim, Passage, Point } from './schemas.ts'

const Answer = z.object({ points: z.array(Point), look: z.array(z.string()) })

const flat = (s: string) => s.replace(/\s+/g, ' ').trim()

/**
 * Lays the rules found next to a claim, for a person to decide. The model picks what bears on the claim; code holds it
 * to the passages it was given and to their own words. It gives no verdict: there is no field for one.
 */
export default defineComponent({
  kind: 'agent',
  name: 'agents/check-claim',
  description: 'Lists what your rules say about an expense claim, each point with the words of the rule, and what a person should look at. It does not approve or refuse.',
  config: z.object({
    model: z.string(),
    prompt: z.string().default('check-claim.main'),
    tries: z.number().int().min(1).default(3),
    timeout: z.number().default(120),
  }),
  prompts: ['check-claim.main'],
  input: z.object({ claim: Claim, passages: z.array(Passage) }),
  output: Checked,
  async run({ input, config, ctx }) {
    const { claim, passages } = input
    const receipt = claim.receipt ? [] : ['No receipt is attached to this claim.']
    // with no rule there is nothing for a model to read, and it must not make one up
    if (!passages.length) return { claim, covered: false, points: [], look: ['No rule was found for this claim.', ...receipt], passages }

    const p = await ctx.prompt(config.prompt, { claim, passages })
    const hint = ctx.feedback.length ? `\n\nYour earlier answer was rejected: ${ctx.feedback.join(' | ')}\nFix exactly that.` : ''
    const res = await ctx.model.generate({ model: config.model, prompt: p.text + hint, meta: { promptKey: config.prompt }, schema: z.toJSONSchema(Answer, { io: 'input' }) })
    const a = Answer.parse(res.json)
    for (const point of a.points) {
      const passage = passages.find((x) => x.id === point.passage)
      if (!passage) throw new Error(`you cited ${point.passage}, which is not among the passages provided (${passages.map((x) => x.id).join(', ')}); cite only provided passages`)
      if (!flat(passage.text).includes(flat(point.quote))) throw new Error(`the quote "${point.quote}" is not in the passage ${point.passage}; copy the words of the rule exactly`)
    }
    return { claim, covered: a.points.length > 0, points: a.points, look: [...new Set([...a.look, ...receipt])], passages }
  },
})
