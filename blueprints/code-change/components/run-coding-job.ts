import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { JobResult, Plan, TaskFields } from './schemas.ts'

const renderPlan = (p: z.infer<typeof Plan>) => [p.summary, ...p.steps.map((s, i) => `${i + 1}. ${s}`), `Files likely to change: ${p.files.join(', ') || 'not known'}`].join('\n')

/**
 * Sends the change to the local runner (Code Hands), which runs a CLI agent in a private copy of the repository and
 * hands back the diff and the test results. When this box is visited again after a failure, the failed test output
 * goes with the job so the agent can fix exactly that. Progress events from the agent land in the run's event log.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/run-coding-job',
  description: 'Runs a coding job on the local runner (Claude Code or Codex, chosen per task) and returns the diff and test results.',
  config: z.object({ tool: z.string().default('code-runner'), timeoutSec: z.number().default(900), maxBudgetUsd: z.number().positive().optional(), timeout: z.number().default(1800) }),
  tools: ['code-runner'],
  input: z.object({ task: TaskFields, plan: Plan, previous: z.any().optional() }),
  output: JobResult,
  async run({ input, config, ctx }) {
    const prev = input.previous as z.infer<typeof JobResult> | undefined
    const attempt = (prev?.attempt ?? 0) + 1
    const previousFailure = !prev
      ? undefined
      : prev.agentOk === false
        ? `The agent stopped before finishing: ${prev.summary}`
        : prev.tests && !prev.tests.passed
          ? prev.tests.outputTail
          : undefined
    const res = await ctx.tools.call<Omit<z.infer<typeof JobResult>, 'attempt'> & { jobId: string }>(config.tool, {
      repo: input.task.repo,
      agent: input.task.agent,
      task: `${input.task.title}\n\n${input.task.description}`,
      plan: renderPlan(input.plan),
      previousFailure,
      model: input.task.model,
      testCommand: input.task.testCommand,
      timeoutSec: config.timeoutSec,
      maxBudgetUsd: config.maxBudgetUsd,
    })
    return JobResult.parse({ ...res, attempt })
  },
})
