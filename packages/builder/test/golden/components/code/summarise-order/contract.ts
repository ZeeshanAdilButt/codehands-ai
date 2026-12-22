// Contract for the box "Summarise the order" (summary)
// Written by Code Hands AI from the interview. Regenerating leaves this file alone if you have edited it.

import { z } from 'zod'

export const config = z.object({})

export const input = z.object({
  order: z.object({
    poNumber: z.string().optional(),
    total: z.number(),
    lines: z.array(z.any()),
  }),
})

export const output = z.object({
  summary: z.string().describe("One line for the log"),
})

export type Input = z.infer<typeof input>
export type Output = z.infer<typeof output>
