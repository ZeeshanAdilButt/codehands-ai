import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { Order } from './schemas.ts'

/** Books the order in the ERP. The key is the same when the step is tried again, so the ERP books it once. */
export default defineComponent({
  kind: 'action',
  name: 'actions/create-sales-order',
  description: 'Writes the order to the ERP, exactly as it was checked or as the person approved it.',
  config: z.object({ connection: z.string().default('nordline-erp-write') }),
  connections: ['config.connection'],
  input: z.object({ order: Order }),
  output: z.object({ orderId: z.string(), status: z.string() }),
  async run({ input, config, ctx }) {
    const erp = await ctx.connections.http(config.connection)
    const r = await erp.request({ method: 'POST', url: '/orders', body: input.order, idempotencyKey: ctx.idempotencyKey })
    // a replay and a trial run write nothing
    if ((r.body as { dryRun?: boolean })?.dryRun) return { orderId: 'none', status: 'not written, this is a trial' }
    if (r.status >= 300) throw new Error(`the ERP answered ${r.status}`)
    const { id, status } = r.body as { id: string; status: string }
    return { orderId: id, status }
  },
})
