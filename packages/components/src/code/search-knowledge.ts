import { z } from 'zod'
import type { KnowledgeAnswer } from '@ap/ports'
import { defineComponent } from '../define.ts'

/** Looks up the passages of the workspace's own documents that answer a question. How it searches is set in the knowledge base. */
export default defineComponent({
  kind: 'code',
  name: 'code/search-knowledge',
  description: 'Finds the passages of your own documents (help articles, manuals, policies, price lists) that answer a question. Give its passages to the step that writes the answer, which cites their ids. `found` is false when nothing fits, so a person can take over. `base` is the short name of a knowledge base under Knowledge.',
  config: z.object({
    base: z.string().default('help-center'),
    /** Passages at most. Without it, what the knowledge base says. */
    max: z.number().int().min(1).max(20).optional(),
    /** Only documents with one of these tags. */
    tags: z.array(z.string()).optional(),
  }),
  tools: ['search-knowledge'],
  input: z.object({
    question: z.string(),
    /** More words to search with, such as the body of the message. */
    more: z.string().optional(),
  }),
  output: z.object({
    found: z.boolean(),
    passages: z.array(z.object({
      id: z.string(), document: z.string(), title: z.string(), heading: z.string().optional(), page: z.number(), text: z.string(), match: z.number(), link: z.string().optional(),
      by: z.record(z.string(), z.object({ rank: z.number(), score: z.number() })),
    })),
    searched: z.array(z.string()),
    warnings: z.array(z.string()),
    sorted: z.object({ model: z.string(), read: z.number(), chosen: z.number() }).optional(),
  }),
  async run({ input, config, ctx }) {
    const question = [input.question, input.more].filter((x) => x?.trim()).join('\n')
    return ctx.tools.call<KnowledgeAnswer>('search-knowledge', { base: config.base, question, take: config.max, tags: config.tags })
  },
})
