import { z } from 'zod'
import { defineComponent } from '../define.ts'

/**
 * Sends one email through a mail connection (Gmail or SMTP). Both offer the same `POST /send`, so the box does not
 * care which. The Message-ID is fixed from the run and box, so a repeated step is recognised (Gmail skips it; SMTP
 * cannot check, and the receiver sees the same Message-ID). A dry run (replay, shadow) sends nothing.
 */
export default defineComponent({
  kind: 'action',
  name: 'actions/send-email',
  description: 'Sends an email through a mail connection.',
  config: z.object({ connection: z.string().default('mail') }),
  connections: ['config.connection'],
  input: z.object({
    to: z.union([z.string(), z.array(z.string())]),
    subject: z.string(),
    text: z.string().optional(),
    html: z.string().optional(),
    inReplyTo: z.string().optional(),
  }),
  output: z.object({ sent: z.boolean(), messageId: z.string().optional(), threadId: z.string().optional() }),
  async run({ input, config, ctx }) {
    if (ctx.dryRun) return { sent: false }
    const http = await ctx.connections.http(config.connection)
    const r = await http.request({ method: 'POST', url: '/send', body: input, idempotencyKey: ctx.idempotencyKey })
    if (r.status >= 300) throw new Error(`mail connection answered ${r.status}`)
    const b = r.body as { messageId?: string; threadId?: string; alreadySent?: boolean }
    return { sent: !b?.alreadySent, messageId: b?.messageId, ...(b?.threadId ? { threadId: b.threadId } : {}) }
  },
})
