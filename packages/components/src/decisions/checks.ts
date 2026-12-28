import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent } from '../define.ts'
import { VerifiedOrder } from '../schemas.ts'

type Order = z.infer<typeof VerifiedOrder>
/** What is wrong with the order, one sentence for each thing. Nothing wrong: an empty list. */
type Check = (o: Order, /** What the reader of the file noticed. */ warnings?: string[]) => string[]

const money = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const named = (l: Order['lines'][number]) => l.sku ?? l.description

/** Checks written in plain words. Each phrase maps to one test. */
export function parseCheck(text: string): Check | undefined {
  const t = text.trim().toLowerCase()
  if (t === 'all products found') return (o) => o.lines.filter((l) => !l.found).map((l) => `The product ${named(l)} is not known`)
  if (t === 'customer found') return (o) => (o.customerFound ? [] : [o.customerName ? `The customer ${o.customerName} is not known` : 'The order does not say who the customer is'])
  if (t === 'order number given') return (o) => (o.poNumber?.trim() ? [] : ['The order has no number, so nobody can say whether it came before'])
  if (t === 'no price mismatch') {
    return (o) => o.lines.filter((l) => l.found && !l.priceOk).map((l) => `The price of ${named(l)} is ${money(l.unitPrice!)} in the order and ${money(l.erpPrice!)} with us`)
  }
  // a part of the order that only the reader saw: the customer may not know that it is there
  if (t === 'nothing hidden in the file') return (_o, warnings = []) => warnings.filter((w) => /\bhidden\b/.test(w)).map((w) => `In the file, ${w}`)
  let m = /^total under (\d+(?:\.\d+)?)$/.exec(t)
  if (m) {
    const limit = Number(m[1])
    return (o) => (o.total < limit ? [] : [`The total is ${money(o.total)}, and from ${money(limit)} on a person decides`])
  }
  m = /^every quantity under (\d+)$/.exec(t)
  if (m) {
    const limit = Number(m[1])
    return (o) => o.lines.filter((l) => l.qty >= limit).map((l) => `${l.qty} of ${named(l)} is unusually many`)
  }
  m = /^at most (\d+) lines$/.exec(t)
  if (m) {
    const limit = Number(m[1])
    return (o) => (o.lines.length <= limit ? [] : [`The order has ${o.lines.length} lines, more than ${limit}`])
  }
  return undefined
}

export default defineComponent({
  kind: 'decision',
  name: 'decisions/checks',
  description: 'Several checks written in plain words. All pass: exit yes. Any fails: exit no, and `failed` says what is wrong in sentences for the person who looks at it.',
  config: z.object({ checks: z.array(z.string()).min(1) }).superRefine((c, ctx) => {
    for (const [i, s] of c.checks.entries()) if (!parseCheck(s)) ctx.addIssue({ code: 'custom', path: ['checks', i], message: `unknown check "${s}"` })
  }),
  ports: ['yes', 'no'],
  input: z.object({ verified: VerifiedOrder, /** The warnings of the box that read the file, for the check "nothing hidden in the file". */ warnings: z.array(z.string()).optional() }),
  output: z.object({ passed: z.boolean(), results: z.array(z.object({ check: z.string(), ok: z.boolean() })), failed: z.array(z.string()) }),
  async run({ input, config }) {
    const found = config.checks.map((check) => ({ check, problems: parseCheck(check)!(input.verified, input.warnings) }))
    const failed = found.flatMap((f) => f.problems)
    return exit(failed.length ? 'no' : 'yes', { passed: !failed.length, results: found.map((f) => ({ check: f.check, ok: !f.problems.length })), failed })
  },
})
