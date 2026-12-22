import { z } from 'zod'
import { modelSpecSchema } from '@ap/core'
import { parseRule } from '../decisions/rules.ts'

/** Something that can be checked. Used for the definition of done and for the check after a step. */
export const CheckSpec = z
  .object({
    name: z.string(),
    /** `tool` calls a tool and reads its answer as `result`; `state` reads the agent's own notes as `state`; `approval` asks a person. */
    kind: z.enum(['tool', 'state', 'approval']).default('tool'),
    tool: z.string().optional(),
    input: z.any().optional(),
    /** Plain rule such as `result.passed == true` or `state.facts.report exists`. */
    rule: z.string().optional(),
    question: z.string().optional(),
  })
  .superRefine((c, ctx) => {
    if (c.kind === 'tool' && !c.tool) ctx.addIssue({ code: 'custom', path: ['tool'], message: 'a tool check needs a tool name' })
    if (c.kind === 'state' && !c.rule) ctx.addIssue({ code: 'custom', path: ['rule'], message: 'a state check needs a rule' })
    if (c.rule && !parseRule(c.rule.replace(/^(result|state)\./, 'data.'))) ctx.addIssue({ code: 'custom', path: ['rule'], message: `cannot read rule "${c.rule}"` })
  })
export type CheckSpec = z.infer<typeof CheckSpec>

export const StepSpec = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]+$/), title: z.string(), instruction: z.string() })
export type StepSpec = z.infer<typeof StepSpec>

/** Stop conditions. Every loop in a long task is bounded by these. */
export const BudgetSpec = z.object({
  /** Model calls in total, planning, sub-agents and compaction included. */
  maxTurns: z.number().int().positive().default(40),
  maxCostUsd: z.number().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  /** Wall-clock seconds worked, summed over every session that worked on this task. */
  maxSeconds: z.number().positive().optional(),
  /** Model calls in a row that finished no step and learned no new fact. */
  maxNoProgress: z.number().int().positive().default(4),
  /** Tries at one step (a failed check or a bad answer ends a try). */
  maxTriesPerStep: z.number().int().positive().default(3),
  maxTurnsPerStep: z.number().int().positive().default(8),
  maxSubagents: z.number().int().min(0).default(6),
  /** After the plan is done and the definition of done still fails, how many times the plan may be extended. */
  maxReplans: z.number().int().min(0).default(1),
})
export type BudgetSpec = z.infer<typeof BudgetSpec>

export const ContextSpec = z.object({
  /** When the context pack is estimated above this, older progress is summarised. The plan and the facts are never dropped. */
  maxTokens: z.number().int().positive().default(6000),
  /** Newest progress entries always kept word for word. */
  keepRecent: z.number().int().min(1).default(6),
  summaryChars: z.number().int().positive().default(1500),
})

export const LongRunConfig = z.object({
  model: modelSpecSchema,
  /** Optional per-role model overrides (plan, step, subagent, compact, replan). Falls back to `model`. */
  models: z
    .object({
      plan: modelSpecSchema.optional(),
      step: modelSpecSchema.optional(),
      subagent: modelSpecSchema.optional(),
      compact: modelSpecSchema.optional(),
      replan: modelSpecSchema.optional(),
    })
    .optional(),
  prompt: z.string().default('long-run.step'),
  planPrompt: z.string().default('long-run.plan'),
  subagentPrompt: z.string().default('long-run.subagent'),
  compactPrompt: z.string().default('long-run.compact'),
  replanPrompt: z.string().default('long-run.replan'),
  /** A written plan given in the workflow. Without it the agent writes its own plan first. */
  steps: z.array(StepSpec).optional(),
  /** Most steps an agent-written plan may have. */
  maxPlanSteps: z.number().int().positive().default(12),
  /** Check run after the step with this id. A step is done only when its check passes. */
  stepChecks: z.record(z.string(), CheckSpec).default({}),
  /** The definition of done: all of these pass, or the task is not done. */
  done: z.array(CheckSpec).default([]),
  /** Tools the agent and its sub-agents may call. */
  tools: z.array(z.string()).default([]),
  budget: BudgetSpec.default(BudgetSpec.parse({})),
  context: ContextSpec.default(ContextSpec.parse({})),
  /** Longest summary kept from a sub-agent. */
  subagentSummaryChars: z.number().int().positive().default(600),
  /** A whole run of this box is long. The harness default of two minutes would cut it. */
  timeout: z.number().default(3600),
  /** If the box itself throws (a crash, a timeout), the harness runs it again and it continues from its last checkpoint. */
  tries: z.number().int().min(1).default(2),
})
export type LongRunConfig = z.infer<typeof LongRunConfig>

export const LongRunInput = z.object({
  goal: z.string().min(1),
  /** Background the agent should have from the start. */
  context: z.string().optional(),
  /** Facts known before the task starts. */
  facts: z.record(z.string(), z.any()).optional(),
})
export type LongRunInput = z.infer<typeof LongRunInput>

export const LongRunOutput = z.object({
  status: z.enum(['done', 'stopped']),
  /** Why it stopped: `budget:turns`, `budget:cost`, `budget:tokens`, `budget:seconds`, `stuck`, `blocked`, `step-failed`, `not-done`. */
  reason: z.string().optional(),
  detail: z.string().optional(),
  summary: z.string(),
  steps: z.array(z.object({ id: z.string(), title: z.string(), status: z.string(), summary: z.string().optional() })),
  facts: z.record(z.string(), z.any()),
  doneChecks: z.array(z.object({ name: z.string(), ok: z.boolean(), detail: z.string() })),
  usage: z.object({ turns: z.number(), tokens: z.number(), costUsd: z.number(), seconds: z.number(), subagents: z.number(), compactions: z.number(), replans: z.number() }),
  /** Where the plan, the progress log and the checkpoints are stored, for a person or a fresh agent. */
  statePath: z.string(),
})
export type LongRunOutput = z.infer<typeof LongRunOutput>

// ---- what is stored ----

export interface PlanStep extends StepSpec {
  status: 'pending' | 'done' | 'failed'
  attempts: number
  summary?: string
}

export interface Usage {
  turns: number
  tokens: number
  costUsd: number
  seconds: number
  subagents: number
  compactions: number
  replans: number
}

export interface LongRunState {
  version: 1
  goal: string
  context?: string
  status: 'planning' | 'running' | 'done' | 'stopped'
  plan: PlanStep[]
  facts: Record<string, unknown>
  /** Progress entries up to `upTo` are replaced in the context by `text`. They stay in the log. */
  compacted: { upTo: number; text: string }
  usage: Usage
  /** Model calls in a row with no new step done and no new fact. */
  noProgress: number
  repeats: number
  lastDigest?: string
  stop?: { reason: string; detail: string }
  doneChecks: { name: string; ok: boolean; detail: string }[]
  nextEntry: number
  checkpoint: number
}

export interface Entry {
  n: number
  ts: string
  kind: 'plan' | 'step' | 'turn' | 'tool' | 'check' | 'subagent' | 'checkpoint' | 'compact' | 'replan' | 'stop' | 'done' | 'note'
  stepId?: string
  text: string
}

export function freshState(input: LongRunInput): LongRunState {
  return {
    version: 1,
    goal: input.goal,
    context: input.context,
    status: 'planning',
    plan: [],
    facts: { ...(input.facts ?? {}) },
    compacted: { upTo: 0, text: '' },
    usage: { turns: 0, tokens: 0, costUsd: 0, seconds: 0, subagents: 0, compactions: 0, replans: 0 },
    noProgress: 0,
    repeats: 0,
    doneChecks: [],
    nextEntry: 1,
    checkpoint: 0,
  }
}
