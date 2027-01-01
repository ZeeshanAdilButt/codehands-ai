import { z } from 'zod'

/** An expense claim as it comes in. Amounts are in the company's own currency, dates as YYYY-MM-DD. */
export const Claim = z.object({
  claimId: z.string().min(1),
  claimant: z.string().min(1),
  /** The kind of cost in a few words, such as "train fare". The rules are searched with it. */
  category: z.string().min(1),
  /** What was bought, in the claimant's words. */
  item: z.string().min(1),
  amount: z.number().positive(),
  spentOn: z.string(),
  submittedOn: z.string(),
  receipt: z.boolean(),
})
export type Claim = z.infer<typeof Claim>

/** A passage of the rules, as the search gives it. `id` is what a point cites. */
export const Passage = z.object({ id: z.string(), title: z.string(), heading: z.string().optional(), text: z.string() })

/** One thing a rule says that bears on the claim: the rule's own words, and what to hold next to them. */
export const Point = z.object({ passage: z.string(), quote: z.string().min(1), note: z.string().min(1) })

/** What the person who decides reads. It holds no verdict: there is no field for one. */
export const Checked = z.object({
  claim: Claim,
  /** False when no rule was found for the claim. */
  covered: z.boolean(),
  points: z.array(Point),
  /** What the person should look at first. Shown with the question. */
  look: z.array(z.string()),
  passages: z.array(Passage),
})
