import { z } from 'zod'
import { modelRequestTarget, modelSpecSchema, quoteInText, stableHash } from '@ap/core'
import { defineComponent } from '@ap/components'
import { Feedback, OpenPoints, Point, Remark } from './schemas.ts'

const Answer = z.object({ works: z.array(Remark), suggestions: z.array(Remark) })
/** Longer than this it would be a rewritten lesson and no suggestion. */
const LONGEST = 400
const said = (v: string | undefined) => ['yes', 'no', 'does not apply'].find((x) => x === v?.trim().toLowerCase().replace(/[.!]$/, ''))

/**
 * Writes the feedback from what was decided on each question, not from an opinion of its own. In code: praise only belongs
 * to a yes and a suggestion to a no, each with words of the lesson, and a question that nobody settled stays out of it.
 */
export default defineComponent({
  kind: 'agent',
  name: 'agents/write-feedback',
  description: 'Writes feedback on a lesson from the settled points of a rubric: what works, and a few suggestions, each tied to a question and to words of the lesson. It gives no score, rewrites nothing and says where the judges differed.',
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
    // three judges who had nothing to hold the facts against only agree that the text sounds right
    const unfounded = input.goalsFound ? [] : input.agreed.filter((p) => p.id === config.facts)
    const agreed = input.agreed.filter((p) => !unfounded.includes(p)).map((p) => ({ ...p, decision: p.judges.find((j) => j.answer !== 'cannot tell')?.answer as string | undefined }))
    const settled = input.settled.points.map((p) => ({ ...p, decision: said(input.settled.settled[p.id]) }))
    const decided = [...agreed, ...settled].filter((p) => p.decision === 'yes' || p.decision === 'no')
    const toChange = decided.filter((p) => p.decision === 'no')
    const leftOpen = [...settled.filter((p) => !p.decision), ...unfounded].map((p) => p.question)

    let works: Remark[] = []
    let suggestions: Remark[] = []
    let problems: string[] = []
    if (decided.length) {
      const points = decided.map((p) => ({ point: p.id, question: p.question, decision: p.decision, judges: p.judges.filter((j) => j.answer === p.decision) }))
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
        differed: settled.map((p) => ({ question: p.question, judges: p.judges, settled: p.decision ?? 'left open' })), leftOpen,
      },
      why: [
        `The judges saw ${input.agreed.length} of ${input.agreed.length + settled.length} points the same way. That is no proof: please read the lesson yourself${sources ? ` and hold it against: ${sources}` : ''}`,
        ...(input.goalsFound ? [] : ['Your documents say nothing about this topic, so nobody checked the facts']),
        ...leftOpen.map((q) => `This is not settled, so the feedback does not mention it: ${q}`),
        ...problems.map((x) => `Left out or not complete: ${x}`),
      ],
      mark: `lesson ${stableHash(input.text.replace(/\s+/g, ' ').trim()).slice(0, 12)}`,
    }
  },
})
