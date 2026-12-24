import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { Receipt } from './schemas.ts'

/** Tells the ERP that the goods of a packing list are here, so the stock is right. */
export default defineComponent({
  kind: 'action',
  name: 'actions/post-goods-receipt',
  description: 'Books the goods of a packing list as received.',
  config: z.object({ connection: z.string().default('nordline-erp-write') }),
  connections: ['config.connection'],
  input: z.object({ receipt: Receipt }),
  output: z.object({ receiptId: z.string(), status: z.string() }),
  async run({ input, config, ctx }) {
    const erp = await ctx.connections.http(config.connection)
    const r = await erp.request({ method: 'POST', url: '/goods-receipts', body: input.receipt, idempotencyKey: ctx.idempotencyKey })
    if ((r.body as { dryRun?: boolean })?.dryRun) return { receiptId: 'none', status: 'not written, this is a trial' }
    if (r.status >= 300) throw new Error(`the ERP answered ${r.status}`)
    const { id, status } = r.body as { id: string; status: string }
    return { receiptId: id, status }
  },
})
