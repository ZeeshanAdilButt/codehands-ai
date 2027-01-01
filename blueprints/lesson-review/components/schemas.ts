import { z } from 'zod'
import { CHECK_ANSWERS } from '@ap/core'

/** What one judge said to one question of the rubric. */
export const Opinion = z.object({ judge: z.string(), answer: z.enum(CHECK_ANSWERS), quote: z.string(), reason: z.string() })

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
  /** Questions nobody settled. The feedback says nothing about them. */
  leftOpen: z.array(z.string()),
})
export type Feedback = z.infer<typeof Feedback>
