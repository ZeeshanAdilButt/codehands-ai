import { z } from 'zod'
import { exit, parseDuration } from '@ap/core'
import type { ReviewContext } from '@ap/ports'
import { defineComponent } from '../define.ts'

const LONGEST = 366 * 86_400_000

/** Asks a person. The run is saved and the worker lets go; an answer resumes it, even days later. */
export default defineComponent({
  kind: 'review',
  name: 'reviews/person',
  description: 'A person looks at the data, may change it, and approves or rejects. It can have a deadline (`due_in`) and ask for two people (`need: 2`).',
  config: z.object({
    who: z.string().default('order desk'),
    question: z.string().default('Please check this and approve or reject.'),
    /** How long somebody has to answer. After that the run leaves through `expired`. */
    due_in: z.union([z.string(), z.number()]).optional().refine((v) => v === undefined || (parseDuration(v) ?? Infinity) <= LONGEST, 'is a duration like 30m, 4h or 2d, of at most 366d'),
    /** Who is named when the time is up: it is asked once more, with the same time again. A name only, it gives nobody rights. */
    escalate_to: z.string().min(1).max(200).optional(),
    /** Tell people once more when half of the time is over. */
    remind: z.boolean().default(false),
    /** How many different people have to approve. One no ends it. */
    need: z.union([z.literal(1), z.literal(2)]).default(1),
  }),
  ports: (config) => (config.due_in === undefined ? ['approved', 'rejected'] : ['approved', 'rejected', 'expired']),
  input: z.object({
    data: z.any(),
    /** Why a person is asked: the rules that failed or the problems found. Shown with the question, so the reviewer sees what fired. */
    why: z.union([z.string(), z.array(z.string())]).optional(),
  }),
  output: z.object({ decision: z.string(), data: z.any(), by: z.string().optional(), comment: z.string().optional() }),
  check: ({ config, exits }) => [
    ...(config.due_in !== undefined && !exits.includes('expired') ? ['with "due_in", its exit "expired" has to lead somewhere: what happens when nobody answers in time?'] : []),
    ...(config.due_in === undefined && config.escalate_to !== undefined ? ['"escalate_to" needs "due_in": when is the time up?'] : []),
    ...(config.due_in === undefined && config.remind ? ['"remind" needs "due_in": half of what time?'] : []),
  ],
  async run({ input, config, ctx }) {
    const why = (Array.isArray(input.why) ? input.why : input.why ? [input.why] : []).filter(Boolean)
    const question = `${config.who}: ${config.question}${why.length ? ` Why: ${why.join('; ')}.` : ''}`
    const a = await (ctx as ReviewContext).askPeople(
      { question, data: input.data, options: ['approved', 'rejected'] },
      { dueInMs: parseDuration(config.due_in), escalateTo: config.escalate_to, remind: config.remind, need: config.need },
    )
    if (a.decision === 'expired') return exit('expired', { decision: 'expired', data: input.data })
    const data = a.changes && input.data && typeof input.data === 'object' ? { ...input.data, ...a.changes } : input.data
    return exit(a.decision === 'approved' ? 'approved' : 'rejected', { decision: a.decision, data, by: a.by, comment: a.comment })
  },
})
