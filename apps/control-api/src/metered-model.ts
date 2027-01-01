import { paidOf } from '@ap/core'
import type { BudgetGuard, Model } from '@ap/ports'

/**
 * The model gateway for a call that belongs to no run, such as a question tried on the Knowledge screen: the daily limit of
 * the workspace stops it, and what it cost counts for that day. A run does the same by itself, and also writes the call down.
 */
export const meteredModel = (model: Model, budgets: BudgetGuard, tenantId: string): Model => ({
  async generate(req) {
    await budgets.checkTenant(tenantId)
    try {
      const r = await model.generate({ ...req, meta: { ...req.meta, tenantId } })
      await budgets.record(tenantId, { costUsd: r.costUsd, tokens: r.tokensIn + r.tokensOut })
      return r
    } catch (e) {
      const paid = paidOf(e)
      if (paid) await budgets.record(tenantId, { costUsd: paid.costUsd, tokens: paid.tokensIn + paid.tokensOut }).catch(() => {})
      throw e
    }
  },
})
