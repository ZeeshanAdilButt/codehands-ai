import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { Facts, Page, PolicyFacts } from './schemas.ts'

const Papers = z.object({ nodes: z.object({ papers: z.object({ details: z.record(z.string(), z.any()), needed: z.array(z.string()), hints: z.array(z.string()) }) }).loose() }).loose()

/** Puts the notice, the policy and the specialist's list on one page, and collects every reason to ask a person. */
export default defineComponent({
  kind: 'code',
  name: 'code/claim-page',
  description: 'Makes the page of a claim file out of everything that is known, also when the policy system or a specialist did not answer. `reasons` says why a person has to look at it; with none of them nobody is asked.',
  config: z.object({}),
  input: z.object({
    kind: z.string(),
    from: z.string(),
    attachments: z.array(z.object({ filename: z.string() }).loose()),
    facts: Facts,
    /** Empty when the policy system did not answer. */
    policy: PolicyFacts.nullish(),
    /** What the specialist's run gave. Empty when none was started. */
    specialist: z.any().optional(),
    error: z.string().nullish(),
    receipt: z.boolean().nullish(),
  }),
  output: z.object({
    page: Page,
    reasons: z.array(z.string()),
    reasonCount: z.number(),
    /** What is remembered of this notice, to show when another one comes for the same day. */
    about: z.object({ lines: z.array(z.object({ item: z.string() })) }),
  }),
  async run({ input }) {
    const { facts, policy } = input
    const reasons = [...facts.reasons, ...(policy ? policy.reasons : ['The policy system did not answer, so the policy was not looked up'])]
    const papers = Papers.safeParse(input.specialist)
    if (input.error) reasons.push(`The list of papers could not be made: ${input.error}`)
    else if (input.specialist != null && !papers.success) reasons.push('The list of papers could not be made: the specialist gave none')
    const openPoints = [
      ...(papers.success ? papers.data.nodes.papers.hints : ['Nobody has listed the papers that are still needed']),
      // a wrong name is no reason to stop: a partner or a parent often writes
      ...(policy?.sameName === false ? [`${facts.reportedBy} is not the name on the policy`] : []),
      ...(input.receipt == null ? ['No confirmation was sent'] : []),
      // an empty list of injuries is not the same as "nobody was hurt", and the word list does not know every way to say either
      ...(facts.hurt.length || facts.nobodyHurt.length ? [] : ['No words about anybody being hurt or not hurt were found. Please look in the notice']),
    ]
    return {
      page: {
        policyNumber: facts.policyNumber,
        lossDate: facts.lossDate,
        lossDay: facts.lossDay,
        kind: input.kind,
        place: facts.place,
        whatHappened: facts.whatHappened,
        reportedBy: facts.reportedBy,
        from: input.from,
        hurt: facts.hurt,
        customerSays: facts.customerSays,
        policy: policy?.facts ?? [],
        details: papers.success ? papers.data.nodes.papers.details : {},
        stillNeeded: papers.success ? papers.data.nodes.papers.needed : [],
        openPoints,
        files: input.attachments.map((a) => a.filename),
        sources: facts.sources,
      },
      reasons,
      reasonCount: reasons.length,
      about: { lines: [{ item: facts.whatHappened || 'nothing said about what happened' }, { item: `reported by ${facts.reportedBy || input.from}` }] },
    }
  },
})
