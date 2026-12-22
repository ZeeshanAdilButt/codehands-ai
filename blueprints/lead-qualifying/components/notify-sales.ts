import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { CrmCheck, LeadFields, Scoring } from './schemas.ts'

/** Tells the sales team about a hot lead in their chat channel. Posts to your own channel only; it never writes to the lead. */
export default defineComponent({
  kind: 'action',
  name: 'actions/notify-sales',
  description: 'Posts a short message about a hot lead (who, why, next step, owner) in the sales chat channel.',
  config: z.object({ connection: z.string().default('chat'), channel: z.string().default('#sales-leads') }),
  connections: ['chat'],
  input: z.object({ lead: LeadFields, scoring: Scoring, crm: CrmCheck }),
  output: z.object({ messageId: z.string(), dryRun: z.boolean().optional() }),
  async run({ input, config, ctx }) {
    const http = await ctx.connections.http(config.connection)
    const l = input.lead
    const who = `${l.name}${l.company ? ` (${l.company})` : ''}`
    const owner = input.crm.accountOwner ? ` Account owner: ${input.crm.accountOwner}.` : ''
    const res = await http.request({
      method: 'POST',
      url: '/messages',
      idempotencyKey: ctx.idempotencyKey,
      body: { channel: config.channel, text: `Hot lead: ${who}, score ${input.scoring.score}. ${input.scoring.reasons.join('; ')}. Next: ${input.scoring.nextStep}.${owner}` },
    })
    if (res.status === 202 && (res.body as any)?.dryRun) return { messageId: 'dry-run', dryRun: true }
    if (res.status >= 300) throw new Error(`chat answered ${res.status}: ${JSON.stringify(res.body)}`)
    return { messageId: (res.body as { id: string }).id }
  },
})
