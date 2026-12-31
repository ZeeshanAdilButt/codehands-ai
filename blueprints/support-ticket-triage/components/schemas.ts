import { z } from 'zod'

export const Category = z.enum(['billing', 'account', 'technical', 'shipping', 'other'])
export const Priority = z.enum(['low', 'normal', 'high', 'urgent'])

export const Triage = z.object({
  category: Category,
  priority: Priority,
  sentiment: z.enum(['angry', 'neutral', 'happy']),
  summary: z.string(),
})
export type Triage = z.infer<typeof Triage>

/** A passage of a document, as the search gives it. `id` is what a reply cites. */
export const Article = z.object({ id: z.string(), title: z.string(), heading: z.string().optional(), text: z.string() })
export type Article = z.infer<typeof Article>

export const Draft = z.object({
  reply: z.string().min(1),
  usedArticles: z.array(z.string()),
  confidence: z.number().min(0).max(1),
  priority: Priority,
  category: Category,
})
export type Draft = z.infer<typeof Draft>
