import { exit } from '@ap/core'
import { defineComponent } from '../define.ts'
import { DocumentStore, MemoryStore } from '../long-run/store.ts'
import { LongRunner } from '../long-run/runner.ts'
import { LongRunConfig, LongRunInput, LongRunOutput } from '../long-run/types.ts'

/**
 * An agent for a task that takes many steps, maybe hours, and must still finish well. See docs/long-running.md.
 * It writes (or is given) a plan, works it in small steps that are each checked and saved as a checkpoint, keeps a
 * progress log a fresh agent can continue from, hands pieces to sub-agents that start with a fresh context, summarises
 * old progress before the context fills, and stops on a budget. Done means the definition of done passes.
 * Leaves through `done` or `stopped`.
 */
export default defineComponent({
  kind: 'long-agent',
  name: 'agents/long-run',
  description: 'Works a long task from a written plan in small checked steps, with checkpoints, sub-agents, context compaction and a budget.',
  config: LongRunConfig,
  ports: ['done', 'stopped'],
  // the tools it may call are the ones the workflow author lists in `config.tools`, so the component allows any name
  tools: ['*'],
  prompts: ['long-run.plan', 'long-run.step', 'long-run.subagent', 'long-run.compact', 'long-run.replan'],
  input: LongRunInput,
  output: LongRunOutput,
  async run({ input, config, ctx }) {
    // Replay and shadow runs work in memory: they must never continue, or change, the real task's saved state.
    // the tenant's own folder comes first: the file store refuses any other key
    const path = `${ctx.tenantId}/longrun/${ctx.runId}/${ctx.nodeId}`
    const store = ctx.dryRun ? new MemoryStore(path) : new DocumentStore(ctx.documents, path)
    const out = await new LongRunner({ ctx, config, input, store }).go()
    return exit(out.status, out)
  },
})
