import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent } from '../define.ts'
import { VerifiedOrder } from '../schemas.ts'

type Order = z.infer<typeof VerifiedOrder>
type Check = (o: Order) => boolean

/** Checks written in plain words. Each phrase maps to one test. */
export function parseCheck(text: string): Check | undefined {
  const t = text.trim().toLowerCase()
  if (t === 'all products found') return (o) => o.allFound
  if (t === 'customer found') return (o) => o.customerFound
  if (t === 'no price mismatch') return (o) => o.lines.every((l) => l.priceOk)
  let m = /^total under (\d+(?:\.\d+)?)$/.exec(t)
  if (m) return (o) => o.total < Number(m![1])
  m = /^every quantity under (\d+)$/.exec(t)
  if (m) return (o) => o.lines.every((l) => l.qty < Number(m![1]))
  m = /^at most (\d+) lines$/.exec(t)
  if (m) return (o) => o.lines.length <= Number(m![1])
  return undefined
}

export default defineComponent({
  kind: 'decision',
  name: 'decisions/checks',
  description: 'Several checks written in plain words. All pass: exit yes. Any fails: exit no.',
  config: z.object({ checks: z.array(z.string()).min(1) }).superRefine((c, ctx) => {
    for (const [i, s] of c.checks.entries()) if (!parseCheck(s)) ctx.addIssue({ code: 'custom', path: ['checks', i], message: `unknown check "${s}"` })
  }),
  ports: ['yes', 'no'],
  input: z.object({ verified: VerifiedOrder }),
  output: z.object({ passed: z.boolean(), results: z.array(z.object({ check: z.string(), ok: z.boolean() })) }),
  async run({ input, config }) {
    const results = config.checks.map((c) => ({ check: c, ok: parseCheck(c)!(input.verified) }))
    const passed = results.every((r) => r.ok)
    return exit(passed ? 'yes' : 'no', { passed, results })
  },
})
