import { z } from 'zod'
import { InputError } from '@ap/core'
import { defineComponent } from '../define.ts'

const money = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** Fills a letter that a person wrote once. No model writes to the customer, so nothing in it can surprise anybody. */
export default defineComponent({
  kind: 'code',
  name: 'code/fill-letter',
  description: 'Puts values into a fixed letter that a person wrote: {{amount}} in the text becomes the field "amount" of `data`, and a list becomes one line for each entry. No model is asked. A value that is not there stops it, so no letter goes out with a gap. Give `re`, the subject of the email it answers, or set a `subject`.',
  config: z.object({
    text: z.string().min(1).meta({ title: 'The letter', description: 'Write {{amount}} where the value "amount" goes.', multiline: true }),
    subject: z.string().min(1).optional().meta({ title: 'Subject', description: 'Only for a letter that answers no email. It can hold {{values}} too.' }),
    money: z.array(z.string()).default(['amount']).meta({ title: 'Values that are money', description: 'They are written with two decimals, such as 1,250.00.' }),
  }),
  input: z.object({
    data: z.record(z.string(), z.unknown()),
    /** The subject of the email this answers. */
    re: z.string().optional(),
  }),
  output: z.object({ subject: z.string(), text: z.string() }),
  check: ({ config, in: given }) => (given.re === undefined && !config.subject ? ['it needs a subject: map `re` to the subject of the email it answers, or set `subject`'] : []),
  async run({ input, config }) {
    const show = (name: string, v: unknown): string => {
      if (Array.isArray(v)) return v.map((x) => `- ${typeof x === 'number' ? x : show(name, x)}`).join('\n')
      if (typeof v === 'number') return config.money.includes(name) ? money(v) : v.toLocaleString('en-US')
      if (v !== null && typeof v === 'object') throw new InputError(`"${name}" holds several fields, and a letter can only show a text, a number or a list of them`)
      return String(v)
    }
    const fill = (text: string) => text.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name: string) => {
      const value = input.data[name]
      if (value === undefined || value === null) throw new Error(`the letter asks for "${name}", and there is no such value`)
      return show(name, value)
    })
    const text = fill(config.text)
    // a subject is one line, whatever a value holds
    return { subject: config.subject && input.re === undefined ? fill(config.subject).replace(/\s+/g, ' ') : `Re: ${(input.re ?? '').replace(/^(re:\s*)+/i, '')}`, text }
  },
})
