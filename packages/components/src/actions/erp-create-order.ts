import { z } from 'zod'
import { defineComponent } from '../define.ts'
import { VerifiedOrder } from '../schemas.ts'

/** Creates the order in the ERP. Idempotent: the run and box make the key, and the ERP ignores a repeat. */
export default defineComponent({
  kind: 'action',
  name: 'actions/erp-create-order',
  description: 'POSTs the verified order to the ERP.',
  config: z.object({ connection: z.string().default('erp-api'), path: z.string().default('/orders') }),
  connections: ['erp-api'],
  input: z.object({ order: VerifiedOrder }),
  output: z.object({ orderId: z.string(), status: z.string(), dryRun: z.boolean().optional() }),
  async run({ input, config, ctx }) {
    const http = await ctx.connections.http(config.connection)
    const o = input.order
    const res = await http.request({
      method: 'POST',
      url: config.path,
      idempotencyKey: ctx.idempotencyKey,
      body: { customerId: o.customerId, reference: o.poNumber, currency: o.currency, total: o.total, lines: o.lines.map((l) => ({ productId: l.productId, qty: l.qty })) },
    })
    if (res.status === 202 && (res.body as any)?.dryRun) return { orderId: 'dry-run', status: 'not sent', dryRun: true }
    if (res.status >= 300) throw new Error(`ERP answered ${res.status}: ${JSON.stringify(res.body)}`)
    const b = res.body as { id: string; status?: string }
    return { orderId: b.id, status: b.status ?? 'created' }
  },
})
