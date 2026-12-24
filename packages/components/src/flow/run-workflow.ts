import { z } from 'zod'
import { exit } from '@ap/core'
import type { WaitingContext } from '@ap/ports'
import { defineComponent } from '../define.ts'

/**
 * Hands a part of the work to another workflow of the workspace. It gets a run of its own, with its own page, cost and
 * reviews, so one workflow can lead several specialists, and each of them can be tried and changed alone.
 */
export default defineComponent({
  kind: 'wait',
  name: 'flow/run-workflow',
  description: "Starts another workflow of the workspace (`workflow`); its input is what that workflow's trigger takes. It waits for the end and has two exits: `finished` (the result of every box in `output.nodes`) and `failed` (`error`). With `wait: false` it only starts it and goes on at once, by its one exit.",
  config: z.object({
    workflow: z.string().min(1),
    wait: z.boolean().default(true),
  }),
  ports: (config) => (config.wait === false ? ['default'] : ['finished', 'failed']),
  input: z.record(z.string(), z.unknown()),
  output: z.object({ runId: z.string().optional(), output: z.unknown().optional(), error: z.string().optional() }),
  outputs: ({ config }) => (config.wait === false ? z.object({ runId: z.string() }) : z.object({ runId: z.string(), output: z.unknown(), error: z.string() })),
  check: ({ config, exits }) => (config.wait ? ['finished', 'failed'] : []).filter((e) => !exits.includes(e)).map((e) => `its exit "${e}" has to lead somewhere`),
  async run({ input, config, ctx }) {
    const r = await (ctx as WaitingContext).runWorkflow({ workflow: config.workflow, input, wait: config.wait })
    if (!config.wait) return r.runId ? { runId: r.runId } : {}
    return r.status === 'finished' ? exit('finished', { runId: r.runId, output: r.output }) : exit('failed', { runId: r.runId, error: r.error })
  },
})
