import { z } from 'zod'
import { CHECK_ANSWERS } from '@ap/core'

/**
 * What one judge said to one question of the rubric. `proof` is what the judge step found out about the quote: "found",
 * "none" when there are no words, or "not in the text". An answer with words that are not in the lesson counts as "cannot tell".
 */
export const Opinion = z.object({ judge: z.string(), answer: z.enum(CHECK_ANSWERS), quote: z.string(), reason: z.string(), proof: z.string().optional() })
export type Opinion = z.infer<typeof Opinion>

export const Point = z.object({ id: z.string(), question: z.string(), judges: z.array(Opinion) })
export type Point = z.infer<typeof Point>

/** `settled` holds the editor's answer for each open point, by its id. Empty until they write it. */
export const OpenPoints = z.object({ settled: z.record(z.string(), z.string()), points: z.array(Point) })

export const Remark = z.object({ point: z.string(), quote: z.string(), text: z.string() })
export type Remark = z.infer<typeof Remark>

/** What is put beside the draft. There is no score in it, and nothing about the author. */
export const Feedback = z.object({
  kind: z.literal('lesson-feedback'),
  draft: z.string(),
  file: z.string().optional(),
  works: z.array(Remark),
  suggestions: z.array(Remark),
  /** Where the judges did not see the same, with what the editor made of it. */
  differed: z.array(z.object({ question: z.string(), judges: z.array(Opinion), settled: z.string() })),
  /** Where not every judge gave an answer that counts, and those who did gave the same one. */
  partly: z.array(z.object({ question: z.string(), answer: z.string(), judges: z.array(Opinion) })).default([]),
  /** Questions nobody settled. The feedback says nothing about them. */
  leftOpen: z.array(z.string()),
})
export type Feedback = z.infer<typeof Feedback>
