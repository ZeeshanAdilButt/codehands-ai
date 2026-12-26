import { z } from 'zod'
import { defineComponent } from '@ap/components'

/** Adds one row to the table. The run and the step make the key, so a step that is tried again saves the claim once. */
export default defineComponent({
  kind: 'action',
  name: 'actions/save-expense',
  description: 'Saves a claim as one row of a data table of this workflow, with who approved it when a person did.',
  config: z.object({ table: z.string().default('expense_claims') }),
  tools: ['table-insert'],
  input: z.object({
    claim: z.object({ shop: z.string().nullish(), date: z.string().nullish(), amount: z.number().nullish(), currency: z.string().nullish(), kind: z.string().nullish(), receipt: z.string(), sent_by: z.string() }),
    approved_by: z.string().optional(),
  }),
  output: z.object({ saved: z.boolean(), claim: z.string() }),
  async run({ input, config, ctx }) {
    const { date, ...claim } = input.claim
    const { inserted } = await ctx.tools.call<{ inserted: boolean }>('table-insert', {
      table: config.table,
      row: { claim: ctx.idempotencyKey, ...claim, bought_on: date ?? null, decision: input.approved_by ? 'approved by finance' : 'followed every rule', approved_by: input.approved_by ?? null },
    })
    return { saved: inserted, claim: ctx.idempotencyKey }
  },
})
