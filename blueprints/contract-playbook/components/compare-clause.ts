import { z } from 'zod'
import { exit, modelRequestTarget, modelSpecSchema, quoteInText } from '@ap/core'
import { defineComponent } from '@ap/components'
import { Clause, Finding, RATINGS, Rule } from './schemas.ts'

const Answer = z.object({
  findings: z.array(z.object({
    rating: z.enum(RATINGS),
    rules: z.array(z.string()).describe('Ids of the rules on this one topic. Empty for "not covered"'),
    quote: z.string().describe('Words copied from the clause or from what belongs to it'),
    reason: z.string().describe('One short sentence'),
  })),
})

/**
 * Holds one clause against the rules of the playbook that were found for it. What can be checked is checked in code: each
 * finding names a rule it was given and quotes words that are there. That shows where to look, not that the rating is right.
 */
export default defineComponent({
  kind: 'agent',
  name: 'agents/compare-clause',
  description: 'Holds one clause of a contract against the rules of your playbook: standard, accepted fallback, not accepted or not covered, one finding for each duty in it. Each finding quotes the contract and names the rule. Exit `unproven` when that did not work in any try: a person has to read the clause.',
  config: z.object({
    model: modelSpecSchema,
    prompt: z.string().default('compare-clause.main'),
    tries: z.number().int().min(1).default(3),
    timeout: z.number().default(120),
  }),
  prompts: ['compare-clause.main'],
  ports: ['compared', 'unproven'],
  input: z.object({ clause: Clause, rules: z.array(Rule) }),
  output: z.object({ clause: z.string(), title: z.string(), clauseText: z.string(), findings: z.array(Finding), problems: z.array(z.string()) }),
  async run({ input, config, ctx }) {
    const { clause, rules } = input
    const about = { clause: clause.number, title: clause.title, clauseText: clause.text }
    const notCovered = (quote: string, quoteFrom: string, reason: string): Finding => ({ ...about, topic: '', rating: 'not covered', quote, quoteFrom, reason, rules: [] })
    const firstLine = clause.text.split('\n')[0]!.trim()
    // without a rule there is nothing to compare with, and no model is asked what it thinks of the clause
    if (!rules.length) return exit('compared', { ...about, findings: [notCovered(firstLine, clause.number, 'The playbook has no rule that fits this clause.')], problems: [] })

    const p = await ctx.prompt(config.prompt, { number: clause.number, clause: clause.text, attached: clause.attached, rules: rules.map((r) => ({ id: r.id, topic: r.title, text: r.text })) })
    const hint = ctx.feedback.length ? `\n\nYour earlier answer was rejected: ${ctx.feedback.join(' | ')}\nFix exactly that.` : ''
    const res = await ctx.model.generate({ ...modelRequestTarget(config.model), prompt: p.text + hint, meta: { promptKey: config.prompt }, schema: z.toJSONSchema(Answer) })
    const given = Answer.safeParse(res.json)
    const problems: string[] = []
    const findings: Finding[] = []
    if (!given.success) problems.push(`the answer does not have the shape that was asked for: ${given.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`)
    else if (!given.data.findings.length) problems.push('there is no finding; a clause that no rule is about is "not covered"')
    for (const [i, f] of (given.data?.findings ?? []).entries()) {
      const quoteFrom = quoteInText(f.quote, clause.text) ? clause.number : clause.attached.find((a) => quoteInText(f.quote, a.text))?.from
      if (!quoteFrom) { problems.push(`finding ${i + 1}: the quote is not in the contract, word for word: "${f.quote.slice(0, 200)}"`); continue }
      if (f.rating === 'not covered') { findings.push(notCovered(f.quote, quoteFrom, f.reason)); continue }
      const unknown = f.rules.filter((id) => !rules.some((r) => r.id === id))
      const named = rules.filter((r) => f.rules.includes(r.id))
      if (unknown.length) problems.push(`finding ${i + 1}: there is no rule ${unknown.join(', ')}; name only the rules you were given`)
      else if (!named.length) problems.push(`finding ${i + 1}: "${f.rating}" needs the rule that says so; without one it is "not covered"`)
      else if (new Set(named.map((r) => r.title)).size > 1) problems.push(`finding ${i + 1}: its rules are about different topics; make one finding for each topic`)
      else findings.push({ ...about, topic: named[0]!.title, rating: f.rating, quote: f.quote, quoteFrom, reason: f.reason, rules: named })
    }
    if (!problems.length) return exit('compared', { ...about, findings, problems })
    if (ctx.attempt < config.tries) throw new Error(problems.join('; '))
    // half an answer would look like a whole one, so nothing of it counts
    return exit('unproven', { ...about, findings: [], problems })
  },
})
