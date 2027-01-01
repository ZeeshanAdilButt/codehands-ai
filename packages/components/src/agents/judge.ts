import { z } from 'zod'
import { CHECKLIST_SYSTEM, CHECK_ANSWERS, checkSchema, checklistAnswerSchema, checklistPrompt, checklistSchema, countedAnswer, exit, joinVotes, modelRequestTarget, modelSpecSchema, readCheckAnswers, type CheckedAnswer } from '@ap/core'
import { defineComponent } from '../define.ts'

/** The core list with the names a person sees in the settings. The id is made by the screen and has none. */
const Questions = z.array(checkSchema.extend({
  question: checkSchema.shape.question.meta({ title: 'Question', multiline: true }),
  must: checkSchema.shape.must.meta({ title: 'Must be met' }),
  needsQuote: checkSchema.shape.needsQuote.meta({ title: 'A yes needs a quote', description: 'A yes counts only with words copied from the text. For a question about something that is in the text, not about something that is missing from it.' }),
})).superRefine((checks, ctx) => {
  for (const i of checklistSchema.safeParse(checks).error?.issues ?? []) ctx.addIssue({ code: 'custom', path: i.path, message: i.message })
})

const Verdict = z.enum(['pass', 'fail', 'unsure'])
const turned = <T>(list: T[], by: number) => [...list.slice(by % list.length), ...list.slice(0, by % list.length)]

/**
 * Rates an open text, such as a reply or a report, against questions that somebody who knows the job wrote. The model
 * answers the questions; the result is worked out in code (packages/core/src/checklist.ts). `unsure` is an exit of its own,
 * so that the cases a model cannot settle go to a person. How good its answers are depends on the model and the questions.
 */
export default defineComponent({
  kind: 'agent',
  name: 'agents/judge',
  description: 'Rates a text against a list of yes or no questions, each asked so that yes is good. `checks` is a list of { id, question, must }. Exit `fail` when a question that must be met gets a no, `unsure` when one cannot be told, when its quote is not in the text or when the votes differ, and `pass` otherwise: send `unsure` to a person. A question that is not a must only warns. A yes counts without a quote, and `warnings` names each such yes; with `needsQuote: true` on a question its yes counts only with words of the text. `votes` asks several times. `about` is what the text answers, such as the email. `why` says in sentences what was wrong, for the next step or the person.',
  config: z.object({
    model: modelSpecSchema,
    checks: Questions.meta({ title: 'Questions', description: 'Ask each one so that yes is the good answer. Only a question that must be met can fail the text.' }),
    as: z.string().max(300).optional().meta({ title: 'Read it as', description: 'Whose eyes to read it with, such as "a customer who is new to this".' }),
    votes: z.number().int().min(1).max(5).default(1).meta({ title: 'Times to ask', description: 'With 3, the answer that at least two of them give counts. Each one is a paid call.' }),
    tries: z.number().int().min(1).default(2),
    timeout: z.number().default(300),
    on_fail: z.enum(['stop', 'skip']).default('stop'),
  }).superRefine((c, ctx) => {
    // models that agree word their reasons differently, and the doubt between them would be lost
    if (typeof c.model === 'object' && c.model.strategy === 'consensus') ctx.addIssue({ code: 'custom', path: ['model'], message: 'cannot be a vote between models here; set `votes`, or use one judge for each model and code/compare-answers' })
  }),
  ports: ['pass', 'fail', 'unsure'],
  input: z.object({
    text: z.string(),
    /** What the text answers or has to fit. Quotes from it do not count. */
    about: z.any().optional(),
  }),
  output: z.object({
    result: Verdict,
    /** The share of the votes with this result, from 0 to 1. */
    agree: z.number(),
    votes: z.array(Verdict),
    answers: z.array(z.object({
      id: z.string(), question: z.string(), must: z.boolean(),
      /** What the answer counts as: one whose quote is not in the text counts as "cannot tell", and so does a yes without a quote where the question needs one. */
      answer: z.enum(CHECK_ANSWERS),
      quote: z.string(), reason: z.string(), proof: z.enum(['found', 'none', 'not in the text', 'not shown']), agree: z.number(),
    })),
    why: z.array(z.string()),
    warnings: z.array(z.string()),
  }),
  async run({ input, config, ctx }) {
    const { checks } = config
    const done = (o: { result: z.infer<typeof Verdict>; agree: number; votes: z.infer<typeof Verdict>[]; answers: (CheckedAnswer & { agree: number })[]; why: string[]; warnings: string[] }) =>
      exit(o.result, { ...o, answers: o.answers.map((a) => { const c = checks.find((x) => x.id === a.id)!; return { ...a, question: c.question, must: c.must, answer: countedAnswer(a) } }) })
    // no model is paid to read nothing
    if (!input.text.trim()) return done({ result: 'unsure', agree: 1, votes: [], answers: [], why: ['There is no text to read.'], warnings: [] })

    const about = typeof input.about === 'string' || input.about === undefined || input.about === null ? input.about ?? undefined : JSON.stringify(input.about, null, 2)
    const hint = ctx.feedback.length ? `\n\nYour earlier answer was rejected: ${ctx.feedback.join(' | ')}\nFix exactly that.` : ''
    // a question whose quote was made up on an earlier try keeps the doubt: its yes now needs words, or leaving the quote empty would pass
    const doubted = new Set([...ctx.feedback.join(' | ').matchAll(/the quote for "([^"]+)" is not in the text/g)].map((m) => m[1]))
    const asked = checks.map((c) => (doubted.has(c.id) ? { ...c, needsQuote: true } : c))
    const votes: CheckedAnswer[][] = []
    for (let n = 0; n < config.votes; n++) {
      const res = await ctx.model.generate({
        ...modelRequestTarget(config.model),
        system: config.as?.trim() ? `${CHECKLIST_SYSTEM}\nRead the text as ${config.as.trim()} would.` : CHECKLIST_SYSTEM,
        // each vote gets the questions in another order, because the same call twice says little more than once
        prompt: checklistPrompt({ checks: turned(asked, n), text: input.text, about }) + hint,
        schema: checklistAnswerSchema(checks),
        meta: { promptKey: 'judge.checklist' },
      })
      const answers = readCheckAnswers(asked, res.json, input.text)
      const unproven = answers.filter((a) => a.proof === 'not in the text' || a.proof === 'not shown')
      if (unproven.length && ctx.attempt < config.tries) {
        throw new Error(unproven.map((a) => (a.proof === 'not shown'
          ? `the yes to "${a.id}" needs words of the text that show it: copy them into "quote", or answer "cannot tell"`
          : `the quote for "${a.id}" is not in the text, word for word: "${a.quote.slice(0, 200)}"`)).join('; '))
      }
      votes.push(answers)
    }

    const joined = joinVotes(checks, votes)
    const say = (id: string) => {
      const a = joined.answers.find((x) => x.id === id)!
      const why = a.proof === 'not in the text' ? `It quotes words that are not in the text: "${a.quote.slice(0, 200)}"` : a.proof === 'not shown' ? 'It said yes without words of the text that show it.' : a.reason
      return `${checks.find((c) => c.id === id)!.question} ${countedAnswer(a)[0]!.toUpperCase()}${countedAnswer(a).slice(1)}.${why ? ` ${why}` : ''}`
    }
    return done({
      result: joined.result, agree: joined.agree, votes: joined.votes, answers: joined.answers,
      why: joined.result === 'pass' ? [] : joined.decidedBy.map(say),
      warnings: [...joined.warnings.map(say), ...joined.unshown.map((id) => `${checks.find((c) => c.id === id)!.question} Yes, but it quoted no words of the text that show it.`)],
    })
  },
})
