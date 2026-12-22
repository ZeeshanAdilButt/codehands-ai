import { z } from 'zod'

export const TaskFields = z.object({
  title: z.string(),
  description: z.string(),
  /** A repository the local runner has been told about, by name. */
  repo: z.string(),
  /** Which CLI agent does the work. Chosen per task. */
  agent: z.enum(['claude', 'codex']),
  /** Overrides the repository's test command. */
  testCommand: z.string().optional(),
  model: z.string().optional(),
})
export type TaskFields = z.infer<typeof TaskFields>

export const Plan = z.object({
  summary: z.string(),
  steps: z.array(z.string()).min(1),
  files: z.array(z.string()),
  risk: z.enum(['low', 'medium', 'high']),
})
export type Plan = z.infer<typeof Plan>

export const TestOutcome = z.object({
  ran: z.boolean(),
  command: z.string().nullable(),
  passed: z.boolean(),
  exitCode: z.number().nullable(),
  outputTail: z.string(),
})

export const JobResult = z.object({
  jobId: z.string(),
  agent: z.enum(['claude', 'codex']),
  branch: z.string(),
  attempt: z.number(),
  agentOk: z.boolean(),
  timedOut: z.boolean(),
  summary: z.string(),
  costUsd: z.number().optional(),
  eventCount: z.number(),
  files: z.array(z.string()),
  diff: z.string(),
  diffTruncated: z.boolean(),
  tests: TestOutcome,
})
export type JobResult = z.infer<typeof JobResult>

export const DiffReview = z.object({
  verdict: z.enum(['approve', 'changes']),
  comments: z.array(z.string()),
  risk: z.enum(['low', 'medium', 'high']),
  files: z.array(z.string()),
  testsPassed: z.boolean(),
})
export type DiffReview = z.infer<typeof DiffReview>
