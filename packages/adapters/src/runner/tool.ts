import type { Tool } from '@ap/ports'
import { codingJobSchema, type RunnerEvent } from './types.ts'
import type { LocalRunner } from './local-runner.ts'

/** The tool name boxes use: `ctx.tools.call('code-runner', job)`. */
export const CODE_RUNNER_TOOL = 'code-runner'

/**
 * Wraps a runner as a tool. Every event the agent produces is written into the run's event log as it happens
 * (`runner.event`), and the call itself is recorded like any tool call, so a replay answers it from the record
 * and never starts an agent.
 */
export function createCodeRunnerTool(runner: LocalRunner): Tool {
  return {
    name: CODE_RUNNER_TOOL,
    description: 'Sends a coding job to a local CLI agent (Claude Code or Codex) in a private copy of a repository. Returns the diff and the test results.',
    async call(input, { emit, signal }) {
      const job = codingJobSchema.parse(input)
      const onEvent = async (e: RunnerEvent) => {
        await emit?.({ ...e })
      }
      return runner.run(job, onEvent, { signal })
    },
  }
}
