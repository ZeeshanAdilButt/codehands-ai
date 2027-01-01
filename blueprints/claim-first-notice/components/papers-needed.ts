import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { ReadNotice } from './schemas.ts'

/** The last step of each specialist. What is on the list is a setting, so the same step serves every kind of loss. */
export default defineComponent({
  kind: 'code',
  name: 'code/papers-needed',
  description: 'Lists the papers and details that are still needed for one kind of loss. `papers` in the settings is the list, each with words that the name of a file would have. A file whose name fits is only named as a hint: nobody has opened it.',
  config: z.object({
    papers: z.array(z.object({ name: z.string(), files: z.array(z.string()).default([]) })),
    /** How the details are called in the list, by the name of the field. */
    details: z.record(z.string(), z.string()).default({}),
  }),
  input: z.object({ read: ReadNotice, attachments: z.array(z.object({ filename: z.string() }).loose()) }),
  output: z.object({ details: z.record(z.string(), z.any()), needed: z.array(z.string()), hints: z.array(z.string()) }),
  async run({ input, config }) {
    const needed: string[] = []
    const hints: string[] = []
    for (const paper of config.papers) {
      const fits = input.attachments.filter((a) => paper.files.some((w) => a.filename.toLowerCase().includes(w.toLowerCase()))).map((a) => a.filename)
      if (fits.length) hints.push(`${paper.name}: ${fits.join(', ')} may be this. Please open it`)
      else needed.push(paper.name)
    }
    for (const [field, name] of Object.entries(config.details)) if (input.read.missing.includes(field)) needed.push(name)
    const details = Object.fromEntries(Object.entries(input.read.fields).filter(([, v]) => v !== null && v !== ''))
    return { details, needed, hints }
  },
})
