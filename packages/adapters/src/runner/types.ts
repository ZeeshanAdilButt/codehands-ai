import { z } from 'zod'

/** The local CLI agents a coding job may be sent to. Chosen per job. */
export const AGENT_KINDS = ['claude', 'codex'] as const
export type AgentKind = (typeof AGENT_KINDS)[number]

export const codingJobSchema = z.object({
  /** Short id, used for the private working copy and the branch. Letters, digits, dash and underscore. Made up when left out, so a recorded call can be replayed with the same input. */
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  /** A repository the runner has been told about, by name. A job can never name a path. */
  repo: z.string(),
  agent: z.enum(AGENT_KINDS),
  /** What to change, in words. */
  task: z.string().min(1),
  /** The approved plan, if there is one. */
  plan: z.string().optional(),
  /** Test output from the last try, so the agent can fix what failed. */
  previousFailure: z.string().optional(),
  model: z.string().optional(),
  /** Overrides the repository's test command. */
  testCommand: z.string().optional(),
  /** Claude Code only: stops the job when it has spent this much. */
  maxBudgetUsd: z.number().positive().optional(),
  timeoutSec: z.number().positive().optional(),
  /** Branch, tag or commit to start from. Default: what the repository has checked out. */
  baseRef: z.string().optional(),
})
export type CodingJob = z.infer<typeof codingJobSchema>

/** One thing the agent did or said, in the same shape for every agent. */
export interface RunnerEvent {
  seq: number
  agent: AgentKind | 'runner'
  kind: 'start' | 'text' | 'tool' | 'tool_result' | 'result' | 'error' | 'stderr' | 'raw' | 'tests' | 'diff'
  text?: string
  data?: Record<string, unknown>
}

export interface TestOutcome {
  ran: boolean
  command: string | null
  passed: boolean
  exitCode: number | null
  /** The last part of the output, which is where the failure is. */
  outputTail: string
}

export interface CodingResult {
  jobId: string
  agent: AgentKind
  branch: string
  /** Did the agent process exit cleanly? A clean exit says nothing about whether the change is right. */
  agentOk: boolean
  exitCode: number | null
  timedOut: boolean
  /** The agent's last message. */
  summary: string
  costUsd?: number
  eventCount: number
  /** A unified diff of everything that changed against the starting commit, new files included. */
  diff: string
  diffTruncated: boolean
  files: string[]
  tests: TestOutcome
  durationMs: number
  /** The working copy, only when the runner was asked to keep it. */
  workdir?: string
}
