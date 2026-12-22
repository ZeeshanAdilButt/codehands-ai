import { z } from 'zod'
import { defineComponent } from '@ap/components'

/** Stores the structured record, with a pointer to the original file. Idempotent: the run and box make the key. */
export default defineComponent({
  kind: 'action',
  name: 'actions/store-record',
  description: 'Saves the extracted fields as a record in your records system, with the original file name and who checked it.',
  config: z.object({ connection: z.string().default('records'), path: z.string().default('/records') }),
  connections: ['records'],
  input: z.object({
    filename: z.string(),
    doc: z.object({ docType: z.string(), fields: z.record(z.string(), z.any()) }),
    ref: z.string().optional(),
  }),
  output: z.object({ recordId: z.string(), status: z.string(), dryRun: z.boolean().optional() }),
  async run({ input, config, ctx }) {
    const http = await ctx.connections.http(config.connection)
    const res = await http.request({
      method: 'POST',
      url: config.path,
      idempotencyKey: ctx.idempotencyKey,
      body: { docType: input.doc.docType, fields: input.doc.fields, sourceFile: input.filename, sourceRef: input.ref },
    })
    if (res.status === 202 && (res.body as any)?.dryRun) return { recordId: 'dry-run', status: 'not sent', dryRun: true }
    if (res.status >= 300) throw new Error(`records system answered ${res.status}: ${JSON.stringify(res.body)}`)
    const b = res.body as { id: string; status?: string }
    return { recordId: b.id, status: b.status ?? 'created' }
  },
})
