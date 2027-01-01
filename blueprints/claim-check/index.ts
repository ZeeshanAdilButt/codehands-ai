import type { ModelRequest } from '@ap/ports'
import { defineBlueprint } from '@ap/blueprints'
import expenseClaim from './components/expense-claim.ts'
import checkClaim from './components/check-claim.ts'

/**
 * An expense claim is read against the company's own rules and a person decides it. There is no chat: the workflow
 * searches the documents with `code/search-knowledge`. Nothing calls a real model.
 */

const day = (s: string) => Date.parse(`${s}T00:00:00Z`) / 86_400_000

/**
 * Plays the model. From the passages it was given it takes the sentences that name a limit, a receipt or a time, and
 * says what in the claim stands next to each. On a claim for a client it first quotes a rule that is not there, and
 * quotes correctly once told.
 */
export function claimModel(req: ModelRequest): unknown {
  if (req.meta?.promptKey !== 'check-claim.main') return { error: 'the demo model does not know this prompt' }
  const told = /Your earlier answer was rejected/.test(req.prompt)
  const claim = JSON.parse(/Claim:\n(\{[\s\S]*?\n\})/.exec(req.prompt)![1]!) as { category: string; amount: number; spentOn: string; submittedOn: string; receipt: boolean }
  const passages = JSON.parse(/Passages:\n(\[[\s\S]*?\n\])/.exec(req.prompt)![1]!) as { id: string; text: string }[]
  const age = Math.round(day(claim.submittedOn) - day(claim.spentOn))
  const points: { passage: string; quote: string; note: string }[] = []
  const look: string[] = []
  for (const p of passages) {
    for (const quote of p.text.split(/(?<=\.)\s+/)) {
      const limit = /(?:up to|limit is) (\d+) dollars/.exec(quote)
      const over = /receipt is needed for every claim over (\d+) dollars/.exec(quote)
      const days = /within (\d+) days/.exec(quote)
      if (limit) {
        points.push({ passage: p.id, quote, note: `The claim is for ${claim.amount} dollars.` })
        if (claim.amount > Number(limit[1])) look.push(`The amount is above ${limit[1]} dollars, which a rule found names (${p.id}).`)
      } else if (over) points.push({ passage: p.id, quote, note: claim.receipt ? 'A receipt is attached.' : 'No receipt is attached.' })
      else if (days) {
        points.push({ passage: p.id, quote, note: `Sent ${age} days after the money was spent.` })
        if (age > Number(days[1])) look.push(`The claim was sent ${age} days after the money was spent.`)
      }
    }
  }
  if (/client/i.test(claim.category) && !told && passages[0]) points.unshift({ passage: passages[0].id, quote: 'A meal with a client is claimed without a limit.', note: 'No limit applies.' })
  return { points, look }
}

export default defineBlueprint(import.meta.url, {
  components: [expenseClaim, checkClaim],
  fakeModel: claimModel,
})
