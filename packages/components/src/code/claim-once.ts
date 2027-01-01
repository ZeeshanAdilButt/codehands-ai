import { z } from 'zod'
import { exit, InputError } from '@ap/core'
import { defineComponent } from '../define.ts'

/** What is done, as far as it says whether the same thing came again. Anything else in the data is left out. */
const About = z.object({
  /** `item` names the product; without it the `sku` or the `description` does. */
  lines: z.array(z.object({ item: z.string().nullish(), sku: z.string().nullish(), description: z.string().nullish(), qty: z.number().nullish() })).default([]),
  total: z.number().nullish(),
})
type About = z.infer<typeof About>

const money = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const named = (l: About['lines'][number]) => l.item ?? l.sku ?? l.description
/** "3 of AB-1", or only what it is when it has no quantity, such as an event. */
const counted = (l: About['lines'][number]) => (l.qty === undefined || l.qty === null ? String(named(l)) : `${l.qty} of ${named(l)}`)
const plain = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ')
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' })

/** What is different now, a sentence for each line. */
export function differences(was: About, now: About): string[] {
  const out: string[] = []
  for (let i = 0; i < Math.max(was.lines.length, now.lines.length); i++) {
    const [a, b] = [was.lines[i], now.lines[i]]
    if (!a) out.push(`Line ${i + 1} is new: ${counted(b!)}`)
    else if (!b) out.push(`Line ${i + 1} is gone: it was ${counted(a)}`)
    else if (named(a) !== named(b)) out.push(`Line ${i + 1}: ${counted(a)} before, ${counted(b)} now`)
    else if (a.qty !== b.qty) out.push(`Line ${i + 1}, ${named(a)}: ${a.qty} before, ${b.qty} now`)
  }
  if (typeof was.total === 'number' && typeof now.total === 'number' && was.total !== now.total) out.push(`The total: ${money(was.total)} before, ${money(now.total)} now`)
  return out
}

/**
 * Asks "have we done this one already?" right before something is written. An idempotency key stops one run from writing
 * twice; this stops the second email with the same order, days later. It stands after the checks and after the person,
 * so an order that was turned down does not count as done.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/claim-once',
  description: 'Writes down in a table that this is being done, just before it is. Exit `new`: go on. `same` or `changed`: an earlier run did it, and `why` says which run, when, and what is different.',
  config: z.object({
    /** A table of the workspace with the columns key, run_id, step (text), at (timestamp) and about (json), and `key` as its key. */
    table: z.string().min(1),
  }),
  ports: ['new', 'same', 'changed'],
  tools: ['table-claim'],
  input: z.object({
    /** What the number belongs to: two customers may both have an order 100. */
    who: z.string().nullish(),
    /** The number that is only used once, like an order number. */
    number: z.string().nullish(),
    about: About,
    /** The id of the email it came in. A draft or a test that plays the same email once more is then not told it was done before; a live run always is. */
    message: z.string().nullish(),
  }),
  output: z.object({ runId: z.string().optional(), why: z.array(z.string()) }),
  async run({ input, config, ctx }) {
    if (!input.number?.trim()) throw new InputError('there is no number to tell this one from another, so nobody can say whether it was done before')
    const key = [input.who ?? 'unknown', input.number].map(plain).join(' / ')
    const r = await ctx.tools.call<{ mine: boolean; runId?: string; at?: string; about?: unknown }>('table-claim', { table: config.table, key, about: input.message ? { ...input.about, message: input.message } : input.about })
    if (r.mine) return exit('new', { why: [] })
    const changed = differences(About.parse(r.about ?? {}), input.about)
    const seen = `${input.number} came in before: run ${r.runId?.slice(-8)}${r.at ? ` on ${day(r.at)}` : ''}`
    return exit(changed.length ? 'changed' : 'same', { runId: r.runId, why: [seen, ...(changed.length ? changed : ['Nothing in it is different'])] })
  },
})
