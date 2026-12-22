import { z } from 'zod'
import { defineComponent } from '../define.ts'

/** Gets the text of an attachment through the convert-to-text tool (recorded, so replay does not touch storage). */
export default defineComponent({
  kind: 'code',
  name: 'code/attachment-text',
  description: 'Turns one attachment into plain text. PDF, Word and Excel keep their pages and the reader used.',
  config: z.object({}),
  tools: ['convert-to-text'],
  input: z.object({ ref: z.string(), filename: z.string(), contentType: z.string() }),
  output: z.object({
    text: z.string(),
    filename: z.string(),
    /** Set when the file was read into pages (PDF, Word, Excel, scans). */
    documentId: z.string().optional(),
    reader: z.string().optional(),
    pages: z.number().optional(),
    warnings: z.array(z.string()).optional(),
  }),
  async run({ input, ctx }) {
    const r = await ctx.tools.call<{ text: string; documentId?: string; reader?: string; pages?: number; warnings?: string[] }>('convert-to-text', { ref: input.ref, contentType: input.contentType, filename: input.filename })
    return { text: r.text, filename: input.filename, documentId: r.documentId, reader: r.reader, pages: r.pages, warnings: r.warnings }
  },
})
