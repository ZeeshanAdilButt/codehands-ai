import { describe, it, expect } from 'vitest'
import { confusionStats, labelFromReview } from '@ap/quality'
import { T } from './helpers.ts'
import { reviewedRuns, runMsg, triagePlatform } from './quality-helpers.ts'

const V1 = 'Is the output right for the input?\nInput: {{input}}\nOutput: {{output}}'
const V2 = 'JUDGE-V2 Compare the words of the message with the label.\nInput: {{input}}\nOutput: {{output}}'

describe('AI judges checked against people', () => {
  it('reads a review answer as pass or fail', () => {
    expect(labelFromReview({ decision: 'approved' })).toBe('pass')
    expect(labelFromReview({ decision: 'approved', changes: { a: 1 } })).toBe('fail')
    expect(labelFromReview({ decision: 'rejected' })).toBe('fail')
    expect(labelFromReview(null)).toBeUndefined()
  })

  it('computes agreement and kappa from a confusion table', () => {
    const s = confusionStats({ pass_pass: 2, pass_fail: 2, fail_pass: 0, fail_fail: 2 })
    expect(s.agreement).toBeCloseTo(4 / 6)
    expect(s.kappa).toBeCloseTo(0.4)
    // all marks and all verdicts of one kind: chance alone gives full agreement, so nothing can be taken out of it
    expect(confusionStats({ pass_pass: 9, pass_fail: 0, fail_pass: 0, fail_fail: 0 })).toEqual({ samples: 9, agreement: 1, kappa: null })
    expect(confusionStats({ pass_pass: 0, pass_fail: 0, fail_pass: 0, fail_fail: 3 }).kappa).toBeNull()
    expect(confusionStats({ pass_pass: 5, pass_fail: 0, fail_pass: 0, fail_fail: 5 }).kappa).toBe(1)
    expect(confusionStats({ pass_pass: 0, pass_fail: 0, fail_pass: 0, fail_fail: 0 }).agreement).toBeNull()
  })

  it('grades a box, keeps verdicts per prompt version, and needs the output in the prompt', async () => {
    const p = await triagePlatform()
    const q = p.quality.judges
    await expect(q.create(T, { workflow: 'triage', nodeId: 'sort', name: 'x', model: 'fake-judge', prompt: 'no variables here' })).rejects.toThrow(/\{\{output\}\}/)
    const id = await q.create(T, { workflow: 'triage', nodeId: 'sort', name: 'sorted right', model: 'fake-judge', prompt: V1 })
    const run = await runMsg(p, 'refund please')
    const g = await q.grade(T, id, run)
    expect(g).toMatchObject({ verdict: 'pass', cached: false, version: 1 })
    const calls = p.fake.calls.length
    expect((await q.grade(T, id, run)).cached).toBe(true)
    expect(p.fake.calls.length).toBe(calls)
    // the judge got the box input and output in its own prompt
    const sent = p.fake.calls.at(-1)!.prompt
    expect(sent).toContain('refund please')
    expect(sent).toContain('"label": "refund"')
    expect(await q.addVersion(T, id, V2)).toBe(2)
    expect((await q.grade(T, id, run)).version).toBe(2)
    expect((await q.get(T, id)).versions.map((v) => v.version)).toEqual([2, 1])
    await expect(q.grade(T, id, 'run_missing')).rejects.toThrow()
    await p.close()
  })

  it('calibrates against reviewed runs: confusion table, warning, and a better version clears it', async () => {
    const p = await triagePlatform()
    const q = p.quality.judges
    const { r2, r3 } = await reviewedRuns(p)
    const id = await q.create(T, { workflow: 'triage', nodeId: 'sort', name: 'sorted right', model: 'fake-judge', prompt: V1, minAgreement: 0.8, minSamples: 5 })

    const c1 = await q.calibrate(T, id)
    expect(c1.samples).toBe(6)
    expect(c1.confusion).toEqual({ pass_pass: 2, pass_fail: 2, fail_pass: 0, fail_fail: 2 })
    expect(c1.agreement).toBeCloseTo(4 / 6)
    expect(c1.warning).toBe(true)
    expect(c1.disagreements.map((d) => d.runId)).toContain(r2)
    expect(c1.disagreements[0]).toMatchObject({ human: 'pass', judge: 'fail' })
    expect((await q.warnings(T))[0]).toMatchObject({ judgeId: id, minAgreement: 0.8 })
    expect((await q.warnings(T))[0].message).toMatch(/67%.*minimum is 80%/)

    await q.addVersion(T, id, V2)
    const c2 = await q.calibrate(T, id)
    expect(c2.version).toBe(2)
    expect(c2.agreement).toBe(1)
    expect(c2.warning).toBe(false)
    expect(await q.warnings(T)).toEqual([])
    expect((await q.calibrations(T, id)).map((c) => c.version)).toEqual([2, 1])
    expect(c2.disagreements).toEqual([])

    // a hand label beats the review answer: the person now says r3 was fine after all
    await q.setHumanLabel(T, r3, 'pass', { nodeId: 'sort', by: 'dana' })
    const c3 = await q.calibrate(T, id)
    expect(c3.confusion.pass_fail).toBe(1)
    await p.close()
  })

  it('does not warn on too few samples', async () => {
    const p = await triagePlatform()
    const q = p.quality.judges
    const id = await q.create(T, { workflow: 'triage', nodeId: 'sort', name: 'few', model: 'fake-judge', prompt: V1, minSamples: 5 })
    const r = await runMsg(p, 'hello there')
    await q.setHumanLabel(T, r, 'pass')
    const c = await q.calibrate(T, id)
    expect(c).toMatchObject({ samples: 1, agreement: 0, warning: false })
    await p.close()
  })
})
