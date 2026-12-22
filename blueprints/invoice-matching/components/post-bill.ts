import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { InvoiceDraft, MatchResult } from './schemas.ts'

/** Posts the invoice to accounting as a bill to pay. Idempotent: the run and box make the key. */
export default defineComponent({
  kind: 'action',
  name: 'actions/post-bill',
  description: 'Creates the bill in the accounting system, with the match result attached.',
  config: z.object({ connection: z.string().default('accounting'), path: z.string().default('/bills') }),
  connections: ['accounting'],
  input: z.object({ invoice: InvoiceDraft, match: MatchResult }),
  output: z.object({ billId: z.string(), status: z.string(), dryRun: z.boolean().optional() }),
  async run({ input, config, ctx }) {
    const http = await ctx.connections.http(config.connection)
    const i = input.invoice
    const res = await http.request({
      method: 'POST',
      url: config.path,
      idempotencyKey: ctx.idempotencyKey,
      body: {
        vendor: i.vendorName, invoiceNumber: i.invoiceNumber, poNumber: i.poNumber, currency: i.currency, total: i.total,
        lines: i.lines, matched: input.match.matched, problems: input.match.problems,
      },
    })
    if (res.status === 202 && (res.body as any)?.dryRun) return { billId: 'dry-run', status: 'not sent', dryRun: true }
    if (res.status >= 300) throw new Error(`accounting answered ${res.status}: ${JSON.stringify(res.body)}`)
    const b = res.body as { id: string; status?: string }
    return { billId: b.id, status: b.status ?? 'created' }
  },
})
