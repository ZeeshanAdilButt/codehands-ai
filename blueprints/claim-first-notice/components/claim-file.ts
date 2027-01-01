import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { Page } from './schemas.ts'

/** The last step before the claim file is opened: it writes down who has looked at it, and that nobody has when nobody did. */
export default defineComponent({
  kind: 'code',
  name: 'code/claim-file',
  description: 'Makes the claim file from the page, as the person left it. `status` is `reviewed` when a person said yes, `not yet reviewed` when somebody was asked and did not answer in time, and `complete notice` when there was nothing to ask.',
  config: z.object({}),
  input: z.object({
    page: Page.loose(),
    /** The number that was looked up. A person may have changed it since. */
    lookedUp: z.string(),
    reasons: z.array(z.string()),
    /** What the handler said, and what was said about a repeat: approved or expired. Empty when nobody was asked. */
    desk: z.string().nullish(),
    deskBy: z.string().nullish(),
    again: z.string().nullish(),
    againBy: z.string().nullish(),
    repeat: z.array(z.string()).nullish(),
  }),
  output: z.object({ claim: Page.extend({ status: z.enum(['complete notice', 'reviewed', 'not yet reviewed']), reviewedBy: z.array(z.string()) }).loose() }),
  async run({ input }) {
    const asked = [input.desk, input.again].filter((d) => d != null)
    const status = !asked.length ? 'complete notice' : asked.includes('expired') ? 'not yet reviewed' : 'reviewed'
    const openPoints = [
      ...input.page.openPoints,
      // what the person was asked about stays open when nobody answered
      ...(input.desk === 'expired' ? input.reasons : []),
      ...(input.again != null ? (input.repeat ?? []) : []),
      ...(input.page.policyNumber !== input.lookedUp ? [`The policy number was filled in by a person and has not been looked up`] : []),
    ]
    return { claim: { ...input.page, openPoints, status, reviewedBy: [...new Set([input.deskBy, input.againBy].filter((b): b is string => !!b))] } }
  },
})
