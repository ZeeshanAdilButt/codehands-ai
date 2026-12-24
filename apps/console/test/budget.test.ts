import { describe, expect, it } from 'vitest'
import { budgetBody, dailyLimit } from '../web/src/budget'

describe('the daily limit that stops runs', () => {
  const current = { scope: 'tenant-day', scope_ref: '', max_cost_usd: 3, max_tokens: 1000, max_steps: null, max_seconds: null }

  it('is the workspace row for the day, not a per run one', () => {
    expect(dailyLimit([{ ...current, scope: 'run' }, current])).toBe(current)
    expect(dailyLimit([])).toBeUndefined()
  })

  it('saves the new amount and sends the other limits back, so they are not lost', () => {
    expect(budgetBody(current, '5.5')).toEqual({ maxCostUsd: 5.5, maxTokens: 1000 })
    expect(budgetBody({ ...current, max_steps: 40, max_seconds: 60 }, '2')).toEqual({ maxCostUsd: 2, maxTokens: 1000, maxSteps: 40, maxSeconds: 60 })
    expect(budgetBody(undefined, '2')).toEqual({ maxCostUsd: 2 })
  })

  it('clears the cost limit for an empty field and keeps the rest', () => {
    expect(budgetBody(current, ' ')).toEqual({ maxTokens: 1000 })
  })

  it('refuses zero, less than zero and text', () => {
    for (const bad of ['0', '-1', 'five', 'Infinity']) expect(budgetBody(current, bad), bad).toBeUndefined()
  })
})
