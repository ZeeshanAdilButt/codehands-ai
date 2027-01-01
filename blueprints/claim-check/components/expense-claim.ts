import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { Claim } from './schemas.ts'

/** Starts a run from one expense claim, as a form or another system sends it. */
export default defineComponent({
  kind: 'trigger',
  name: 'triggers/expense-claim',
  description: 'Someone sends an expense claim: who, what was bought, how much, when, and whether there is a receipt.',
  config: z.object({}),
  input: Claim,
  output: Claim,
  async run({ input }) {
    return input
  },
})
