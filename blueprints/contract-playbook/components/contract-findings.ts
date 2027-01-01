import { z } from 'zod'
import type { KnowledgeAnswer } from '@ap/ports'
import { defineComponent } from '@ap/components'
import { Finding, Rule } from './schemas.ts'

const place = (clause: string) => (/^\d/.test(clause) ? `Clause ${clause}` : clause)
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/** One page for the lawyer: the findings, the topics that no clause is about with the rule that asks for them, and what to look at first. */
export default defineComponent({
  kind: 'code',
  name: 'code/contract-findings',
  description: 'Lays the findings out for the lawyer. Adds to each missing topic the rule that asks for it, and to each finding every rule the playbook has on its topic, so that two rules that say different things are both seen. It approves nothing.',
  config: z.object({ base: z.string().default('contract-playbook') }),
  tools: ['search-knowledge'],
  input: z.object({
    contract: z.string(),
    file: z.string().optional(),
    findings: z.array(Finding),
    /** Clauses that left the comparison without a finding that could be proven, as code/gather keeps them apart. */
    unproven: z.array(z.object({ value: z.object({ clause: z.string(), title: z.string(), clauseText: z.string(), problems: z.array(z.string()) }) })),
    missing: z.array(z.string()),
    warnings: z.array(z.string()),
    toTheReader: z.array(z.string()),
  }),
  output: z.object({
    review: z.object({
      kind: z.literal('contract-review'),
      contract: z.string(),
      file: z.string().optional(),
      notice: z.string(),
      missingTopics: z.array(z.object({ topic: z.string(), rules: z.array(Rule) })),
      findings: z.array(Finding),
      readYourself: z.array(z.object({ clause: z.string(), title: z.string(), clauseText: z.string() })),
      toTheReader: z.array(z.string()),
    }),
    /** What to look at first, a sentence for each. */
    attention: z.array(z.string()),
  }),
  async run({ input, config, ctx }) {
    const known = new Map<string, z.infer<typeof Rule>[]>()
    const rulesOn = async (topic: string) => {
      if (!known.has(topic)) {
        const { passages } = await ctx.tools.call<KnowledgeAnswer>('search-knowledge', { base: config.base, question: topic, take: 20 })
        known.set(topic, passages.filter((p) => same(p.title, topic)).map(({ id, title, text }) => ({ id, title, text })))
      }
      return known.get(topic)!
    }
    const findings = []
    for (const f of input.findings) {
      const more = f.topic ? (await rulesOn(f.topic)).filter((r) => !f.rules.some((x) => x.id === r.id)) : []
      findings.push({ ...f, rules: [...f.rules, ...more] })
    }
    const missingTopics = []
    for (const topic of input.missing) missingTopics.push({ topic, rules: await rulesOn(topic) })

    const twice = new Map(findings.filter((f) => new Set(f.rules.map((r) => r.id.split('#')[0])).size > 1).map((f) => [f.topic, f.rules.map((r) => r.id).join(' and ')]))
    const readYourself = input.unproven.map(({ value: { clause, title, clauseText } }) => ({ clause, title, clauseText }))
    return {
      review: {
        kind: 'contract-review' as const, contract: input.contract, file: input.file,
        notice: 'A comparison with your own playbook, for a lawyer to check. It is not legal advice.',
        missingTopics, findings, readYourself, toTheReader: input.toTheReader,
      },
      attention: [
        ...findings.filter((f) => f.rating === 'not accepted').map((f) => `${place(f.clause)}, ${f.topic}: not accepted${f.quoteFrom === f.clause ? '' : `, because of ${f.quoteFrom}`}`),
        ...missingTopics.map((m) => (m.rules.length
          ? `No clause is about "${m.topic}", and the playbook asks for it (${m.rules.map((r) => r.id).join(', ')})`
          : `No clause is about "${m.topic}". The workflow expects it, but the playbook has no rule with that title`)),
        ...input.unproven.map(({ value: v }) => `${place(v.clause)}: please read it yourself, no finding on it could be proven (${v.problems.join('; ')})${missingTopics.length ? '. A topic that seems to be missing may be in it' : ''}`),
        ...[...twice].map(([topic, ids]) => `The playbook has more than one rule on "${topic}": ${ids}. Please say which one counts`),
        ...input.toTheReader.map((s) => `The contract speaks to whoever reads it, and that changed nothing: "${s}"`),
        ...input.warnings,
      ],
    }
  },
})
