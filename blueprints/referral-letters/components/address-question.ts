import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { Message } from './schemas.ts'

const plain = (s: string) => s.toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const WELL_KNOWN = new Set(['surgery', 'practice', 'clinic', 'medical', 'centre', 'center', 'family', 'health', 'the', 'and', 'dr', 'partners', 'road'])

/**
 * Addresses the question. The address comes from the practice's own list and from nowhere else: an address that stands in
 * a letter can be old, mistyped or somebody else's, and the answer will hold details of a patient.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/address-question',
  description: 'Looks up the email address of the referring practice in a table of the workspace, by its exact name. When it is not there, `message.to` stays empty for a person to fill in, and `why` says so. An address in the letter is shown and never used.',
  config: z.object({
    /** A table of the workspace with the columns name and email. */
    table: z.string().min(1),
  }),
  tools: ['table-find'],
  input: z.object({ practice: z.string(), text: z.string(), subject: z.string(), letter: z.string(), ask: z.array(z.string()), notes: z.array(z.string()), priorityWords: z.array(z.string()) }),
  output: z.object({ message: Message, known: z.boolean(), why: z.array(z.string()) }),
  async run({ input, config, ctx }) {
    const { rows } = await ctx.tools.call<{ rows: { name: string; email: string }[] }>('table-find', { table: config.table, limit: 1000 })
    const name = plain(input.practice)
    const row = name ? rows.find((r) => plain(r.name) === name) : undefined
    const why = [`Missing in the letter: ${input.ask.join('; ')}`]
    if (!row) {
      const parts = new Set(name.split(' ').filter((w) => w.length > 2 && !WELL_KNOWN.has(w)))
      const near = rows.filter((r) => plain(r.name).split(' ').some((w) => parts.has(w))).slice(0, 3)
      why.push(`${input.practice ? `"${input.practice}"` : 'The sender'} is not in your list of practices. Enter the address yourself${near.length ? `. Similar in the list: ${near.map((r) => r.name).join(', ')}` : ''}`)
    }
    const inLetter = [...new Set(input.letter.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) ?? [])].filter((a) => a.toLowerCase() !== row?.email.toLowerCase())
    if (inLetter.length) why.push(`The letter itself gives ${inLetter.join(' and ')}, which was not used. Check it before you use it`)
    why.push(...(input.priorityWords.length ? [`The letter says: ${input.priorityWords.map((s) => `"${s}"`).join(' ')}`] : ['No words about how soon were found in the text that was read. Please look in the letter']), ...input.notes)
    return { message: { to: row?.email ?? '', subject: input.subject, text: input.text }, known: !!row, why }
  },
})
