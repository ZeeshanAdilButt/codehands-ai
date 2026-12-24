import { z } from 'zod'
import { defineComponent } from '../define.ts'

/**
 * Links every extracted field to its place in the document: page, position, and how sure the match is. Fields found
 * nowhere in the pages come back in `missing`, which a decision box can send to a person (the model may have made them up).
 */
export default defineComponent({
  kind: 'code',
  name: 'code/link-fields',
  description: 'Finds the page and position of each extracted field in the document it came from. The places are stored; no screen shows them yet.',
  config: z.object({}),
  tools: ['link-fields'],
  input: z.object({ documentId: z.string().optional(), fields: z.any() }),
  output: z.object({ linked: z.boolean(), found: z.number(), missing: z.array(z.string()), links: z.array(z.any()) }),
  async run({ input, ctx }) {
    if (!input.documentId) return { linked: false, found: 0, missing: [], links: [] }
    const r = await ctx.tools.call<{ links: unknown[]; found: number; missing: string[] }>('link-fields', { documentId: input.documentId, tenantId: ctx.tenantId, fields: input.fields })
    return { linked: true, ...r }
  },
})
