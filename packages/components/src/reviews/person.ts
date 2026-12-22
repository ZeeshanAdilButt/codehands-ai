import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent } from '../define.ts'

/** Asks a person. The run is saved and the worker lets go; an answer resumes it, even days later. */
export default defineComponent({
  kind: 'review',
  name: 'reviews/person',
  description: 'A person looks at the data, may change it, and approves or rejects.',
  config: z.object({ who: z.string().default('order desk'), question: z.string().default('Please check this and approve or reject.') }),
  ports: ['approved', 'rejected'],
  input: z.object({
    data: z.any(),
    /** Why a person is asked: the rules that failed or the problems found. Shown with the question, so the reviewer sees what fired. */
    why: z.union([z.string(), z.array(z.string())]).optional(),
  }),
  output: z.object({ decision: z.string(), data: z.any(), by: z.string().optional(), comment: z.string().optional() }),
  async run({ input, config, ctx }) {
    const why = (Array.isArray(input.why) ? input.why : input.why ? [input.why] : []).filter(Boolean)
    const question = `${config.who}: ${config.question}${why.length ? ` Why: ${why.join('; ')}.` : ''}`
    const a = await ctx.askHuman({ question, data: input.data, options: ['approved', 'rejected'] })
    const data = a.changes && input.data && typeof input.data === 'object' ? { ...input.data, ...a.changes } : input.data
    return exit(a.decision === 'approved' ? 'approved' : 'rejected', { decision: a.decision, data, by: a.by, comment: a.comment })
  },
})
