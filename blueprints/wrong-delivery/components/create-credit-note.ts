import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { Credit } from './schemas.ts'

/** Writes the credit note: exactly the one that was approved, and once. */
export default defineComponent({
  kind: 'action',
  name: 'actions/create-credit-note',
  description: 'Writes a credit note to the ERP.',
  config: z.object({ connection: z.string().default('nordline-erp-write') }),
  connections: ['config.connection'],
  input: z.object({ credit: Credit }),
  output: z.object({ creditNoteId: z.string(), status: z.string() }),
  async run({ input, config, ctx }) {
    const erp = await ctx.connections.http(config.connection)
    const r = await erp.request({ method: 'POST', url: '/credit-notes', body: input.credit, idempotencyKey: ctx.idempotencyKey })
    // a replay and a trial run write nothing
    if ((r.body as { dryRun?: boolean })?.dryRun) return { creditNoteId: 'none', status: 'not written, this is a trial' }
    if (r.status >= 300) throw new Error(`the ERP answered ${r.status}`)
    const { id, status } = r.body as { id: string; status: string }
    return { creditNoteId: id, status }
  },
})
