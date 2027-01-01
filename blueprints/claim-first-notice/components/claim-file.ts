import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { ABOUT_THE_DAY, isDay, onTheDay, Page, PolicyFacts, spoken } from './schemas.ts'

/** The last step before the claim file is opened: it writes down who has looked at it, and that nobody has when nobody did. */
export default defineComponent({
  kind: 'code',
  name: 'code/claim-file',
  description: 'Makes the claim file from the page, as the person left it. When a person changed the day of the loss, the sentence about the policy on that day is worked out again, or taken out when that cannot be done, and an open point says which. `status` is `reviewed` when a person said yes, `not yet reviewed` when somebody was asked and did not answer in time, and `complete notice` when there was nothing to ask.',
  config: z.object({}),
  input: z.object({
    page: Page.loose(),
    /** The number that was looked up. A person may have changed it since. */
    lookedUp: z.string(),
    /** The day that was worked out from the notice and compared with the policy, and the words that say how. A person may have changed the day since. */
    day: z.string(),
    dayWords: z.string(),
    /** What the policy system said. Empty when it did not answer. */
    policy: PolicyFacts.nullish(),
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
    const { page } = input
    const otherNumber = page.policyNumber !== input.lookedUp
    const openPoints = [
      ...page.openPoints,
      // what the person was asked about stays open when nobody answered
      ...(input.desk === 'expired' ? input.reasons : []),
      ...(input.again != null ? (input.repeat ?? []) : []),
      ...(otherNumber ? [`The policy number was filled in by a person and has not been looked up`] : []),
      ...(otherNumber && page.policy.length && input.lookedUp ? [`What is written about the policy is for ${input.lookedUp}, the number that was looked up`] : []),
    ]

    // a day that a person corrected: what was said about the policy on the old day must not stand beside the new one
    let { policy, lossDay } = page
    if (page.lossDate !== input.day) {
      const at = policy.findIndex((s) => ABOUT_THE_DAY.test(s))
      policy = policy.filter((s) => !ABOUT_THE_DAY.test(s))
      const known = !otherNumber && isDay(page.lossDate) && input.policy?.known && input.policy.starts ? onTheDay(page.lossDate, input.policy.starts, input.policy.ends) : undefined
      if (known) {
        policy.splice(at >= 0 ? at : Math.min(1, policy.length), 0, known.fact)
        openPoints.push('The day of the loss was changed by a person, and the policy was compared again with the new day')
        if (!known.inForce) openPoints.push(`${known.fact}. Nobody was asked about this, because it came up after the day was changed`)
      } else openPoints.push('The day of the loss was changed by a person, and the policy was not compared with the new day')
      // words of their own about the day stay as they are
      if (lossDay === input.dayWords) {
        const now = isDay(page.lossDate) ? `${spoken(page.lossDate)} was filled in by a person` : page.lossDate ? `"${page.lossDate}" was filled in by a person` : 'A person took the day out'
        lossDay = `${now}${input.dayWords ? `. Before: ${input.dayWords}` : ''}`
      }
    }
    return { claim: { ...page, policy, lossDay, openPoints, status, reviewedBy: [...new Set([input.deskBy, input.againBy].filter((b): b is string => !!b))] } }
  },
})
