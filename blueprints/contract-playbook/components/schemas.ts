import { z } from 'zod'

/** Worst first: the order in which the lawyer reads them. */
export const RATINGS = ['not accepted', 'not covered', 'accepted fallback', 'standard'] as const

/** Words from elsewhere in the contract that change what a clause says. */
export const Attached = z.object({ from: z.string(), why: z.string(), text: z.string() })
export type Attached = z.infer<typeof Attached>

export const Clause = z.object({ number: z.string(), title: z.string(), text: z.string(), attached: z.array(Attached) })
export type Clause = z.infer<typeof Clause>

/** One rule of the playbook. The title of its document is the topic it is about. */
export const Rule = z.object({ id: z.string(), title: z.string(), text: z.string() })
export type Rule = z.infer<typeof Rule>

export const Finding = z.object({
  clause: z.string(),
  title: z.string(),
  /** The title of the rule it was held against, set in code. Empty when there is no rule. */
  topic: z.string(),
  rating: z.enum(RATINGS),
  quote: z.string(),
  /** Where the quoted words are. It can be another place than the clause, such as a definition. */
  quoteFrom: z.string(),
  reason: z.string(),
  rules: z.array(Rule),
  clauseText: z.string(),
})
export type Finding = z.infer<typeof Finding>
