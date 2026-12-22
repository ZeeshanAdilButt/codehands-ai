import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { Article, Draft, Triage } from './schemas.ts'

/** Drafts a reply from the help articles found. Every article it cites must be one it was given, and without sources it may not sound sure. */
export default defineComponent({
  kind: 'agent',
  name: 'agents/draft-reply',
  description: 'Writes a suggested reply to the customer using only the help articles it was given, and says how confident it is.',
  config: z.object({
    model: z.string(),
    prompt: z.string().default('draft-reply.main'),
    tries: z.number().int().min(1).default(3),
    timeout: z.number().default(120),
    /** Without any article the draft may not claim more confidence than this. */
    maxConfidenceWithoutSources: z.number().default(0.5),
  }),
  prompts: ['draft-reply.main'],
  input: z.object({ subject: z.string(), body: z.string(), triage: Triage, articles: z.array(Article) }),
  output: Draft,
  async run({ input, config, ctx }) {
    const p = await ctx.prompt(config.prompt, { subject: input.subject, body: input.body, triage: input.triage, articles: input.articles })
    const hint = ctx.feedback.length ? `\n\nYour earlier answer was rejected: ${ctx.feedback.join(' | ')}\nFix exactly that.` : ''
    const res = await ctx.model.generate({ model: config.model, prompt: p.text + hint, meta: { promptKey: config.prompt }, schema: z.toJSONSchema(Draft, { io: 'input' }) })
    const raw = res.json as Record<string, unknown>
    const d = Draft.parse({ ...raw, priority: input.triage.priority, category: input.triage.category })
    const given = new Set(input.articles.map((a) => a.id))
    const unknown = d.usedArticles.filter((id) => !given.has(id))
    if (unknown.length) throw new Error(`you cited ${unknown.join(', ')}, which is not among the articles provided (${[...given].join(', ') || 'none'}); cite only provided articles`)
    if (!d.usedArticles.length && d.confidence > config.maxConfidenceWithoutSources) throw new Error(`no article supports this reply, so confidence cannot be above ${config.maxConfidenceWithoutSources}`)
    return d
  },
})
