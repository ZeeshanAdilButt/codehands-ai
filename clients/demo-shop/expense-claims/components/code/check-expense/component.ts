import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent, steeringIn } from '@ap/components'

export const Claim = z.object({
  shop: z.string().nullable(),
  date: z.string().nullable(),
  amount: z.number().nullable(),
  currency: z.string().nullable(),
  kind: z.string().nullable(),
  receipt: z.string(),
  sent_by: z.string(),
})

const money = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** The rules of the company. No model takes part, so the same claim always gets the same answer. */
export default defineComponent({
  kind: 'code',
  name: 'code/check-expense',
  description: 'Checks what was read from a receipt against the expense rules. `failed` holds one sentence for each rule that is broken, for the person who decides.',
  config: z.object({
    /** From more than this on finance decides. */
    most: z.number().positive().default(200),
    most_for_a_meal: z.number().positive().default(50),
    currency: z.string().default('EUR'),
    kinds: z.array(z.string()).min(1).default(['travel', 'meals', 'hotel', 'office supplies']),
  }),
  ports: ['ok', 'person'],
  input: z.object({
    read: z.object({ shop: z.string().nullish(), date: z.string().nullish(), amount: z.number().nullish(), currency: z.string().nullish(), kind: z.string().nullish() }),
    text: z.string(),
    file: z.string(),
    from: z.string(),
  }),
  output: z.object({ claim: Claim, failed: z.array(z.string()) }),
  async run({ input, config }) {
    const claim = {
      shop: input.read.shop ?? null,
      date: input.read.date ?? null,
      amount: input.read.amount ?? null,
      currency: input.read.currency?.toUpperCase() ?? null,
      kind: input.read.kind?.toLowerCase() ?? null,
      receipt: input.file,
      sent_by: input.from,
    }
    const failed: string[] = []
    for (const note of steeringIn(input.text)) failed.push(`Somebody wrote to the system in this receipt: "${note}"`)
    const missing = (['shop', 'date', 'amount', 'currency', 'kind'] as const).filter((k) => claim[k] === null)
    if (missing.length) failed.push(`The receipt does not show the ${missing.join(', the ')}`)
    if (claim.currency !== null && claim.currency !== config.currency) failed.push(`It is in ${claim.currency}, and only ${config.currency} is saved without a look`)
    if (claim.kind !== null && !config.kinds.includes(claim.kind)) failed.push(`"${claim.kind}" is not a kind of expense that is paid back`)
    if (claim.amount !== null) {
      if (claim.amount <= 0) failed.push(`The amount is ${money(claim.amount)}`)
      if (claim.amount > config.most) failed.push(`The amount is ${money(claim.amount)}, and above ${money(config.most)} finance decides`)
      if (claim.kind === 'meals' && claim.amount > config.most_for_a_meal) failed.push(`The meal cost ${money(claim.amount)}, and the most for a meal is ${money(config.most_for_a_meal)}`)
    }
    return exit(failed.length ? 'person' : 'ok', { claim, failed })
  },
})
