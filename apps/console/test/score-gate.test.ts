import { describe, expect, it } from 'vitest'
import { scoreGate, tally } from '../web/src/score-gate.ts'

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

describe('a case whose recorded run was removed by data retention', () => {
  const cases = [{ id: 'kept' }, { id: 'gone' }]
  const gate = (results: Parameters<typeof tally>[1]) => { const t = tally(cases, results); return scoreGate(t.scored ? t : null, t.total, [], t.purged) }
  it('counts neither as failed nor as still to be scored', () => {
    const results = { kept: { score: 1 }, gone: { score: 0, status: 'purged' } }
    expect(tally(cases, results)).toEqual({ ok: 1, scored: 1, total: 1, purged: 1 })
    expect(gate(results)).toMatchObject({ ok: true, text: 'Passes 1 of 1 test case.' })
  })
  it('a case that fails or is not scored still counts', () => {
    expect(gate({ kept: { score: 0 }, gone: { score: 0, status: 'purged' } }).ok).toBe(false)
    expect(gate({ gone: { score: 0, status: 'purged' } })).toMatchObject({ ok: false, text: 'Not scored. Run the tests first.' })
  })
  it('says what to do when no case can be checked any more, instead of asking to run the tests', () => {
    const g = gate({ kept: { score: 0, status: 'purged' }, gone: { score: 0, status: 'purged' } })
    expect(g.ok).toBe(false)
    expect(g.text).toContain('removed by data retention')
    expect(g.text).not.toContain('Run the tests')
  })
})
