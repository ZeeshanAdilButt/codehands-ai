import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent } from '../define.ts'

/**
 * Checks the sentences of a text against the approved memories. A sentence is supported when some memory
 * shares at least `minOverlap` of its words. Any unsupported sentence sends the run out through `unsupported`
 * (usually to a person); otherwise it leaves through `supported`. The lookups go through the `search-memory`
 * tool, so a replay answers them from the record.
 */
export default defineComponent({
  kind: 'decision',
  name: 'decisions/fact-check',
  description: 'Looks each sentence up in the approved memories. All supported: exit supported. Otherwise: exit unsupported.',
  config: z.object({ minOverlap: z.number().int().min(1).default(2), minWords: z.number().int().min(1).default(3) }),
  ports: ['supported', 'unsupported'],
  tools: ['search-memory'],
  input: z.object({ text: z.string() }),
  output: z.object({
    supported: z.boolean(),
    results: z.array(z.object({ claim: z.string(), supported: z.boolean(), evidence: z.object({ id: z.string(), text: z.string() }).nullable() })),
  }),
  async run({ input, config, ctx }) {
    const claims = input.text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => s.split(/\s+/).length >= config.minWords)
    const results = []
    for (const claim of claims) {
      const { matches } = await ctx.tools.call<{ matches: { id: string; text: string; score: number }[] }>('search-memory', { query: claim, limit: 1 })
      const best = matches[0]
      const ok = !!best && best.score >= config.minOverlap
      results.push({ claim, supported: ok, evidence: ok ? { id: best.id, text: best.text } : null })
    }
    const supported = results.every((r) => r.supported)
    return exit(supported ? 'supported' : 'unsupported', { supported, results })
  },
})
