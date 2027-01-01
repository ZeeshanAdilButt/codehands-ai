import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { daysBetween, Facts, PolicyFacts, spoken } from './schemas.ts'

const words = (s: string) => s.toLowerCase().normalize('NFC').split(/[^\p{L}\p{N}'-]+/u).filter((w) => w.length > 1 && !['mr', 'mrs', 'ms', 'miss', 'dr'].includes(w))
const address = (from: string) => (/<([^>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase()
const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`

/** States what the policy system knows. It never says what that means for the claim. */
export default defineComponent({
  kind: 'code',
  name: 'code/policy-facts',
  description: 'Looks up a policy and states plain facts: known or not, in force on the day of the loss or not, the same name or not, the same kind of loss or not. It decides nothing about the claim.',
  config: z.object({ connection: z.string() }),
  connections: ['config.connection'],
  input: z.object({ claim: Facts, kind: z.string(), from: z.string() }),
  output: PolicyFacts,
  async run({ input, config, ctx }) {
    const db = await ctx.connections.database(config.connection)
    const { policyNumber, lossDate, reportedBy } = input.claim
    const facts: string[] = []
    const reasons: string[] = []
    const columns = `number, holder, kind, to_char(starts, 'YYYY-MM-DD') as starts, to_char(ends, 'YYYY-MM-DD') as ends`
    const [p] = policyNumber ? await db.query(`select ${columns} from policies where number = $1`, [policyNumber]) : []
    if (!p) {
      reasons.push(policyNumber ? `There is no policy ${policyNumber} in the policy system` : 'The notice has no policy number')
      // a help for the handler, and not more: anybody can write from a family's address
      const near = await db.query(`select ${columns} from policies where lower(email) = $1 order by number limit 5`, [address(input.from)])
      if (near.length) reasons.push(`Under the address it came from there is ${near.map((r) => `${r.number} (${r.kind}, ${r.holder})`).join(' and ')}. That was not used`)
      return { known: false, inForce: null, fitsKind: null, sameName: null, facts, reasons }
    }
    facts.push(`${p.number} is a ${p.kind} policy of ${p.holder}, from ${spoken(p.starts)}${p.ends ? ` to ${spoken(p.ends)}` : ''}`)

    let inForce: boolean | null = null
    if (lossDate) {
      inForce = lossDate >= p.starts && (!p.ends || lossDate <= p.ends)
      const fact = lossDate < p.starts ? `The day of the loss is ${days(daysBetween(lossDate, p.starts))} before the policy began`
        : inForce ? 'The policy was in force on the day of the loss' : `The day of the loss is ${days(daysBetween(p.ends, lossDate))} after the policy ended`
      facts.push(fact)
      if (!inForce) reasons.push(fact)
    }
    const fitsKind = ['motor', 'home'].includes(input.kind) ? p.kind === input.kind : null
    if (fitsKind === false) reasons.push(`The notice is about a ${input.kind} loss, and ${p.number} is a ${p.kind} policy`)
    const name = words(reportedBy)
    const sameName = name.length ? name.every((w) => words(p.holder).includes(w)) : null
    facts.push(sameName === null ? 'The notice gives no name' : sameName ? 'The name in the notice is the name on the policy' : `${reportedBy} is not the name on the policy`)
    return { known: true, inForce, fitsKind, sameName, facts, reasons }
  },
})
