/** The boxes of the load test (load.test.ts). */
import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { exit } from '@ap/core'
import { manual } from './helpers.ts'

/** Where the action writes what it did to the outside, set by the test. */
export const hold: { write: (runId: string, key: string) => Promise<unknown> } = { write: async () => {} }
/** While closed, the action writes its effect and then never answers, like a worker that died just after. */
export const gate = { closed: false, waiting: 0 }

const effect = defineComponent({
  kind: 'action',
  name: 'actions/effect',
  config: z.object({}),
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run({ input, ctx }) {
    const closed = gate.closed
    await new Promise((r) => setTimeout(r, 30))
    await hold.write(ctx.runId, ctx.idempotencyKey)
    if (closed) {
      gate.waiting++
      await new Promise(() => {})
    }
    return input
  },
})

const ask = defineComponent({
  kind: 'review',
  name: 'reviews/ask',
  config: z.object({}),
  ports: ['approve', 'reject'],
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run({ input, ctx }) {
    const a = await ctx.askHuman({ question: 'ok?', options: ['approve', 'reject'] })
    return exit(a.decision, input)
  },
})

export const components = [manual, effect, ask]
