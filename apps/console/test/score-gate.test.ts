import { describe, expect, it } from 'vitest'
import { scoreGate } from '../web/src/score-gate.ts'

describe('the score gate before going live', () => {
  it('is not met when a case fails and nothing is live to compare with', () => {
    const g = scoreGate({ ok: 0, scored: 1 }, 1, [])
    expect(g.ok).toBe(false)
    expect(g.text).toContain('Passes 0 of 1 test case.')
    expect(scoreGate({ ok: 4, scored: 5 }, 5, []).ok).toBe(false)
  })
  it('is met the first time only when every case passes', () => {
    expect(scoreGate({ ok: 5, scored: 5 }, 5, []).ok).toBe(true)
  })
  it('is not met without a score, or with cases not scored yet', () => {
    expect(scoreGate(null, 3, []).ok).toBe(false)
    expect(scoreGate({ ok: 2, scored: 2 }, 3, []).ok).toBe(false)
  })
  it('compares with what is live or canary: no fewer cases than either', () => {
    expect(scoreGate({ ok: 4, scored: 5 }, 5, [{ name: 'live', ok: 3, scored: 5 }]).ok).toBe(true)
    const g = scoreGate({ ok: 3, scored: 5 }, 5, [{ name: 'live', ok: 4, scored: 5 }, { name: 'canary', ok: 5, scored: 5 }])
    expect(g.ok).toBe(false)
    expect(g.text).toContain('canary')
  })
  it('is never met when no case passes at all', () => {
    expect(scoreGate({ ok: 0, scored: 2 }, 2, [{ name: 'live', ok: 0, scored: 2 }]).ok).toBe(false)
  })
})
