import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { money } from './schemas.ts'

const show = (name: string, v: unknown): string => {
  if (Array.isArray(v)) return v.map((x) => `- ${x}`).join('\n')
  if (typeof v === 'number') return name === 'amount' ? money(v) : v.toLocaleString('en-US')
  return String(v)
}

/** Fills a letter that a person wrote once. No model writes to the customer, so nothing in it can surprise anybody. */
export default defineComponent({
  kind: 'code',
  name: 'code/fill-letter',
  description: 'Puts values into a fixed letter: {{amount}} in the text becomes the field "amount" of the data.',
  config: z.object({ text: z.string().min(1) }),
  input: z.object({
    data: z.record(z.string(), z.unknown()),
    /** The subject of the email this answers. */
    re: z.string(),
  }),
  output: z.object({ subject: z.string(), text: z.string() }),
  async run({ input, config }) {
    const text = config.text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
      const value = input.data[name]
      if (value === undefined || value === null) throw new Error(`the letter asks for "${name}", and there is no such value`)
      return show(name, value)
    })
    return { subject: `Re: ${input.re.replace(/^(re:\s*)+/i, '')}`, text }
  },
})
