import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { Draft } from './schemas.ts'

/**
 * Puts a suggested reply on the ticket in the help desk, for a person to send. It never emails the customer.
 * Idempotent: the run and box make the key.
 */
export default defineComponent({
  kind: 'action',
  name: 'actions/helpdesk-reply',
  description: 'Adds a suggested reply (and, in escalate mode, an assignment to senior support) to the ticket. Never sends anything to the customer.',
  config: z.object({ connection: z.string().default('helpdesk'), mode: z.enum(['suggest', 'escalate']).default('suggest'), path: z.string().default('/suggested-replies') }),
  connections: ['helpdesk'],
  input: z.object({ ticketRef: z.string(), draft: Draft }),
  output: z.object({ suggestionId: z.string(), mode: z.string(), dryRun: z.boolean().optional() }),
  async run({ input, config, ctx }) {
    const http = await ctx.connections.http(config.connection)
    const res = await http.request({
      method: 'POST',
      url: config.path,
      idempotencyKey: ctx.idempotencyKey,
      body: {
        ticketRef: input.ticketRef, kind: 'suggested-reply', reply: input.draft.reply, sources: input.draft.usedArticles,
        confidence: input.draft.confidence, priority: input.draft.priority, category: input.draft.category,
        ...(config.mode === 'escalate' ? { assignTo: 'senior-support' } : {}),
      },
    })
    if (res.status === 202 && (res.body as any)?.dryRun) return { suggestionId: 'dry-run', mode: config.mode, dryRun: true }
    if (res.status >= 300) throw new Error(`help desk answered ${res.status}: ${JSON.stringify(res.body)}`)
    return { suggestionId: (res.body as { id: string }).id, mode: config.mode }
  },
})
