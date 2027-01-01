import { z } from 'zod'
import { modelRequestTarget, modelSpecSchema, quoteInText, stableHash } from '@ap/core'
import { defineComponent } from '@ap/components'
import { Feedback, OpenPoints, Point, Remark, type Opinion } from './schemas.ts'

const Answer = z.object({ works: z.array(Remark), suggestions: z.array(Remark) })
/** Longer than this it would be a rewritten lesson and no suggestion. */
const LONGEST = 400
const said = (v: string | undefined) => ['yes', 'no', 'does not apply'].find((x) => x === v?.trim().toLowerCase().replace(/[.!]$/, ''))
const names = (list: string[]) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list[0] ?? '')

/**
 * Writes the feedback from what was decided on each question, not from an opinion of its own. In code: praise only belongs
 * to a yes and a suggestion to a no, each with words of the lesson, and a question that nobody settled stays out of it.
 *
 * Also in code: what the judges agreed on only stands when at least two of them gave an answer that counts. A yes counts
 * with words that are in the lesson. The judge step lets a yes without words through, so it is weighed here. The editor
 * reads how many points every judge answered, and which judge could not tell, gave no words or quoted what is not there.
 */
export default defineComponent({
  kind: 'agent',
  name: 'agents/write-feedback',
  description: 'Writes feedback on a lesson from the settled points of a rubric: what works, and a few suggestions, each tied to a question and to words of the lesson. It gives no score, rewrites nothing and says where the judges differed, and which of them could not answer, said yes without words of the lesson or quoted words that are not in it. A point that the judges agreed on needs two answers that count.',
  config: z.object({
    model: modelSpecSchema,
    prompt: z.string().default('write-feedback.main'),
    suggestions: z.number().int().min(1).max(10).default(5).meta({ title: 'Suggestions at most' }),
    /** The question that cannot be answered without a document on the topic. */
    facts: z.string().default('facts').meta({ title: 'Id of the question about the facts' }),
    tries: z.number().int().min(1).default(3),
    timeout: z.number().default(120),
  }),
  prompts: ['write-feedback.main'],
  input: z.object({
    draft: z.string(),
    file: z.string().optional(),
    text: z.string(),
    agreed: z.array(Point),
    settled: OpenPoints,
    /** Passages of the school's own documents. */
    school: z.array(z.any()),
    /** False when none of them is about the topic of this lesson. */
    goalsFound: z.boolean().default(true),
  }),
  output: z.object({
    feedback: Feedback,
    /** What the editor should know before they approve. */
    why: z.array(z.string()),
    /** The same for the same text, whatever the file is called. */
    mark: z.string(),
  }),
  async run({ input, config, ctx }) {
    const school = input.school as { title?: string; text?: string }[]
    const counts = (j: Opinion, answer: string | undefined) => j.answer === answer && (answer !== 'yes' || (!!j.quote.trim() && quoteInText(j.quote, input.text)))
    const judgeCount = new Set([...input.agreed, ...input.settled.points].flatMap((p) => p.judges.map((j) => j.judge))).size
    const weighed = input.agreed.map((p) => {
      const answer: string | undefined = p.judges.find((j) => j.answer !== 'cannot tell')?.answer
      const counting = p.judges.filter((j) => counts(j, answer))
      const rest = p.judges.filter((j) => !counting.includes(j))
      const unproven = rest.filter((j) => j.proof === 'not in the text')
      const quiet = rest.filter((j) => j.answer === 'cannot tell' && !unproven.includes(j))
      const bare = rest.filter((j) => j.answer === 'yes' && answer === 'yes')
      const apart = rest.filter((j) => j.answer !== 'cannot tell' && !bare.includes(j))
      const others = [
        quiet.length ? `${names(quiet.map((j) => j.judge))} could not tell` : '',
        bare.length ? `${names(bare.map((j) => j.judge))} said yes without words of the lesson` : '',
        ...apart.map((j) => `${j.judge} said ${j.answer}`),
        ...unproven.map((j) => `${j.judge}: ${j.reason}`),
      ].filter(Boolean).join('; ')
      // one voice is no agreement
      return { ...p, decision: answer, counting, others, stands: counting.length >= Math.min(2, judgeCount) }
    })
    // three judges who had nothing to hold the facts against only agree that the text sounds right
    const unfounded = input.goalsFound ? [] : weighed.filter((p) => p.id === config.facts)
    const agreed = weighed.filter((p) => p.stands && !unfounded.includes(p))
    const unshown = weighed.filter((p) => !p.stands && !unfounded.includes(p))
    const partly = agreed.filter((p) => p.counting.length < judgeCount)
    const settled = input.settled.points.map((p) => { const decision = said(input.settled.settled[p.id]); return { ...p, decision, counting: p.judges.filter((j) => counts(j, decision)) } })
    const decided = [...agreed, ...settled].filter((p) => p.decision === 'yes' || p.decision === 'no')
    const toChange = decided.filter((p) => p.decision === 'no')
    const unsettled = [...settled.filter((p) => !p.decision), ...unfounded].map((p) => p.question)
    const leftOpen = [...unsettled, ...unshown.map((p) => p.question)]

    let works: Remark[] = []
    let suggestions: Remark[] = []
    let problems: string[] = []
    if (decided.length) {
      const points = decided.map((p) => ({ point: p.id, question: p.question, decision: p.decision, judges: p.counting.map(({ judge, answer, quote, reason }) => ({ judge, answer, quote, reason })) }))
      const p = await ctx.prompt(config.prompt, { most: config.suggestions, points, school: school.map(({ title, text }) => ({ title, text })), text: input.text })
      const hint = ctx.feedback.length ? `\n\nYour earlier answer was rejected: ${ctx.feedback.join(' | ')}\nFix exactly that.` : ''
      const res = await ctx.model.generate({ ...modelRequestTarget(config.model), prompt: p.text + hint, meta: { promptKey: config.prompt }, schema: z.toJSONSchema(Answer) })
      const given = Answer.parse(res.json)
      const good = (list: Remark[], decision: string, name: string) => list.filter((r) => {
        const wrong = decided.find((x) => x.id === r.point)?.decision !== decision ? `"${r.point}" was not decided with ${decision}`
          : !quoteInText(r.quote, input.text) ? `its quote is not in the lesson, word for word: "${r.quote.slice(0, 200)}"`
          : !r.text.trim() ? 'it says nothing'
          : r.text.length > LONGEST ? `it is longer than ${LONGEST} characters; suggest, do not rewrite` : undefined
        if (wrong) problems.push(`${name} on "${r.point}": ${wrong}`)
        return !wrong
      })
      works = good(given.works, 'yes', 'what works')
      suggestions = good(given.suggestions, 'no', 'suggestion')
      if (suggestions.length > config.suggestions) problems.push(`there are ${suggestions.length} suggestions, and ${config.suggestions} is the most`)
      suggestions = suggestions.slice(0, config.suggestions)
      const without = toChange.filter((x) => !suggestions.some((s) => s.point === x.id))
      if (without.length && suggestions.length < config.suggestions) problems.push(`no suggestion on ${without.map((x) => `"${x.id}"`).join(', ')}, which was decided with no`)
      if (problems.length && ctx.attempt < config.tries) throw new Error(problems.join('; '))
    }
    const sources = [...new Set(school.map((s) => s.title).filter(Boolean))].join(', ')
    return {
      feedback: {
        kind: 'lesson-feedback' as const, draft: input.draft, file: input.file, works, suggestions,
        differed: settled.map((p) => ({ question: p.question, judges: p.judges, settled: p.decision ?? 'left open' })),
        partly: partly.map((p) => ({ question: p.question, answer: p.decision ?? '', judges: p.judges })), leftOpen,
      },
      why: [
        `${judgeCount === 1 ? 'The judge' : `All ${judgeCount} judges`} saw ${weighed.filter((p) => p.counting.length === judgeCount).length} of ${input.agreed.length + settled.length} points the same way. That is no proof: please read the lesson yourself${sources ? ` and hold it against: ${sources}` : ''}`,
        ...partly.map((p) => `Only ${p.counting.length} of ${judgeCount} judges answered "${p.question}", and they said ${p.decision} (${p.others})`),
        ...unshown.map((p) => `${p.counting.length ? `Only ${names(p.counting.map((j) => j.judge))}` : 'No judge'} gave an answer that counts to "${p.question}" (${p.others}), so it is not settled and the feedback does not mention it`),
        ...(input.goalsFound ? [] : ['Your documents say nothing about this topic, so nobody checked the facts']),
        ...unsettled.map((q) => `This is not settled, so the feedback does not mention it: ${q}`),
        ...problems.map((x) => `Left out or not complete: ${x}`),
      ],
      mark: `lesson ${stableHash(input.text.replace(/\s+/g, ' ').trim()).slice(0, 12)}`,
    }
  },
})
