import { z } from 'zod'
import { defineComponent } from '../define.ts'

/** Gets the text of an attachment through the convert-to-text tool (recorded, so replay does not touch storage). */
export default defineComponent({
  kind: 'code',
  name: 'code/attachment-text',
  description: 'Turns one attachment into plain text. PDF, Word and Excel keep their pages and the reader used. `readable` is false when there is no text in it, like a scan.',
  config: z.object({}),
  tools: ['convert-to-text'],
  input: z.object({
    ref: z.string().optional(),
    filename: z.string(),
    contentType: z.string(),
    /** A document that is text already, like the body of an email. Then there is no file to open. */
    text: z.string().optional(),
  }).refine((d) => d.ref !== undefined || d.text !== undefined, 'a document has a stored file (ref) or a text'),
  output: z.object({
    text: z.string(),
    filename: z.string(),
    /** False when nothing was found to read, so the next box does not guess at an empty page. */
    readable: z.boolean(),
    /** Set when the file was read into pages (PDF, Word, Excel, scans). */
    documentId: z.string().optional(),
    reader: z.string().optional(),
    pages: z.number().optional(),
    warnings: z.array(z.string()).optional(),
  }),
  async run({ input, ctx }) {
    const r = input.text !== undefined
      ? { text: input.text }
      : await ctx.tools.call<{ text: string; documentId?: string; reader?: string; pages?: number; warnings?: string[] }>('convert-to-text', { ref: input.ref, contentType: input.contentType, filename: input.filename })
    return { filename: input.filename, readable: r.text.trim() !== '', ...r }
  },
})
