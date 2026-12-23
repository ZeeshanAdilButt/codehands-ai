import { z } from 'zod'
import { defineComponent } from '../define.ts'

/** Marker for the compiler: it runs the boxes after its default exit once per item, then leaves through "done". */
export default defineComponent({
  kind: 'for-each',
  name: 'flow/for-each',
  description: 'Runs the boxes inside the loop once for each item of a list. `parallel` handles that many items at once.',
  config: z.object({ parallel: z.number().int().min(1).max(8).default(1) }),
  input: z.object({}),
  output: z.object({ items: z.array(z.any()), count: z.number() }),
  async run() {
    throw new Error('for-each is run by the compiler, not by the harness')
  },
})
