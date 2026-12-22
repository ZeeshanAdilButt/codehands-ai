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

export const Article = z.object({ id: z.string(), title: z.string(), body: z.string() })
export type Article = z.infer<typeof Article>

export const Draft = z.object({
  reply: z.string().min(1),
  usedArticles: z.array(z.string()),
  confidence: z.number().min(0).max(1),
  priority: Priority,
  category: Category,
})
export type Draft = z.infer<typeof Draft>
