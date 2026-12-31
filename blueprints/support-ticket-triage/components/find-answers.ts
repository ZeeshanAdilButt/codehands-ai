import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { Article, Category } from './schemas.ts'

const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'you', 'your', 'our', 'are', 'was', 'not', 'can', 'how', 'why', 'what', 'when', 'will', 'does'])
const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w))

/**
 * What this blueprint used before there were knowledge bases (`code/search-knowledge`). It stays for workflows that were
 * deployed with it. Looks up help articles in the knowledge base (read only): the ticket's category first, then the ones sharing the most words with the summary.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/find-answers',
  description: 'Finds the help articles that best fit a ticket from the knowledge base.',
  config: z.object({ connection: z.string().default('knowledge'), max: z.number().int().min(1).default(3) }),
  connections: ['knowledge'],
  input: z.object({ category: Category, summary: z.string() }),
  output: z.object({ articles: z.array(Article) }),
  async run({ input, config, ctx }) {
    const db = await ctx.connections.database(config.connection)
    const rows = await db.query<{ id: string; title: string; text: string }>('select id, title, body as text from kb_articles where category = $1 and published order by id', [input.category])
    const q = new Set(words(input.summary))
    const ranked = rows
      .map((r) => ({ r, overlap: words(`${r.title} ${r.text}`).filter((w) => q.has(w)).length }))
      .filter((x) => x.overlap > 0)
      .sort((a, b) => b.overlap - a.overlap || a.r.id.localeCompare(b.r.id))
      .slice(0, config.max)
    return { articles: ranked.map((x) => x.r) }
  },
})
