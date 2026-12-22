import { z } from 'zod'
import { defineComponent } from '../define.ts'

/** Starts a run from one uploaded or forwarded file. Ingress has already stored the file; this gives the rest of the workflow a clean reference. */
export default defineComponent({
  kind: 'trigger',
  name: 'triggers/document',
  description: 'A file arrives (upload, shared folder, forwarded email). Gives the file name, type and a reference to the stored original.',
  config: z.object({ source: z.string().default('upload') }),
  input: z.object({
    filename: z.string(),
    contentType: z.string(),
    /** Key in object storage. */
    ref: z.string(),
    from: z.string().optional(),
    note: z.string().optional(),
  }),
  output: z.object({ filename: z.string(), contentType: z.string(), ref: z.string(), from: z.string().optional(), note: z.string().optional() }),
  async run({ input }) {
    return input
  },
})
