import { describe, it, expect } from 'vitest'
import { errorSignature } from '@ap/quality'
import { T } from './helpers.ts'
import { BASE_PROMPT, IMPROVED_PROMPT, qualityModel, review, reviewedRuns, runMsg, triagePlatform } from './quality-helpers.ts'

async function withTestSet(p: Awaited<ReturnType<typeof triagePlatform>>) {
  const runs = await reviewedRuns(p)
  const expected = { r1: 'refund', r2: 'other', r3: 'refund', r4: 'refund', r5: 'other', r6: 'refund' } as const
  for (const [k, label] of Object.entries(expected)) await p.services.tests.createCaseFromRun(T, (runs as any)[k], { name: k, expected: { nodes: { sort: { label } } } })
  return runs
}

describe('prompt improvement proposals', () => {
  it('proposes, scores by replay against the live version, and approval makes a version without moving a label', async () => {
    const p = await triagePlatform()
    await withTestSet(p)
    const live = (await p.services.deployments.labels(T, 'triage')).live.bundleId
    const before = (await p.services.prompts.versions(T, 'sort.main'))[0]

    const prop = await p.quality.proposals.propose(T, { workflow: 'triage', key: 'sort.main', model: 'fake-proposer', by: 'dana' })
    expect(prop.status).toBe('pending')
    expect(prop.candidateText).toBe(IMPROVED_PROMPT)
    expect(prop.baseText).toBe(BASE_PROMPT)
    expect(prop.cases).toBe(6)
    expect(prop.baselineScore).toBeCloseTo(4 / 6)
    expect(prop.candidateScore).toBe(1)
    expect(prop.scoreDiff).toBeCloseTo(2 / 6)
    expect(prop.details.filter((d) => d.diff > 0).map((d) => d.name).sort()).toEqual(['r3', 'r6'])
    expect(prop.bundleId).toBe(live)
    // the proposer saw the failures it was meant to fix
    expect(p.fake.calls.find((c) => c.meta?.promptKey === 'proposal:sort.main')!.prompt).toContain('chargeback')
    // scoring ran as replays, never as live runs
    const modes = await p.root.forTenant(T).query(`select mode, count(*)::int as n from runs group by mode`)
    expect(Object.fromEntries(modes.map((m) => [m.mode, m.n])).replay).toBe(12)

    // nothing changed yet
    let versions = await p.services.prompts.versions(T, 'sort.main')
    expect(versions).toHaveLength(1)
    expect(versions[0].id).toBe(before.id)

    const approved = await p.quality.proposals.approve(T, prop.id, 'dana')
    expect(approved).toMatchObject({ version: 2, label: 'proposed' })
    versions = await p.services.prompts.versions(T, 'sort.main')
    expect(versions).toHaveLength(2)
    expect(versions.find((v) => v.version === 2)!.labels).toEqual(['proposed'])
    expect(versions.find((v) => v.version === 1)!.labels).toEqual(['live'])
    expect((await p.services.deployments.labels(T, 'triage')).live.bundleId).toBe(live)
    expect((await p.quality.proposals.get(T, prop.id))).toMatchObject({ status: 'approved', createdVersion: 2, decidedBy: 'dana' })
    await expect(p.quality.proposals.approve(T, prop.id, 'dana')).rejects.toThrow(/already decided/)
    await p.close()
  })

  it('says of an open text whether the new ones read better than the old ones', async () => {
    // scripted: every text passes the questions, and of two texts the one with "refund" is better
    const p = await triagePlatform({ fakeModel: (req) => {
      if (!req.meta?.promptKey?.startsWith('judge:')) return qualityModel(req)
      if (!req.prompt.includes('<first>')) return { answers: [{ id: 'clear', answer: 'yes', quote: '', reason: '' }] }
      return { reason: 'r', better: /<first>\nrefund/.test(req.prompt) ? 'first' : 'second' }
    } })
    await withTestSet(p)
    const judgeId = await p.quality.judges.create(T, { workflow: 'triage', nodeId: 'sort', name: 'clear', model: 'fake-judge', checks: [{ id: 'clear', question: 'Is it clear?' }], text: 'output.label' })
    await p.services.tests.setRules(T, 'triage', [{ path: 'nodes.sort.label', type: 'judge', judgeId }])
    const prop = await p.quality.proposals.propose(T, { workflow: 'triage', key: 'sort.main', model: 'fake-proposer' })
    expect(prop).toMatchObject({ baselineScore: 1, candidateScore: 1, comparison: [{ path: 'nodes.sort.label', judgeId, wins: 2, ties: 4, losses: 0, notCompared: 0 }] })
    expect((await p.quality.proposals.get(T, prop.id))!.comparison).toEqual(prop.comparison)
    await p.close()
  })

  it('says so when the judge takes the same place in both orders, and does not show that as plain ties', async () => {
    // scripted: of two texts the first one is always the better one
    const p = await triagePlatform({ fakeModel: (req) => {
      if (!req.meta?.promptKey?.startsWith('judge:')) return qualityModel(req)
      if (!req.prompt.includes('<first>')) return { answers: [{ id: 'clear', answer: 'yes', quote: '', reason: '' }] }
      return { reason: 'r', better: 'first' }
    } })
    await withTestSet(p)
    const judgeId = await p.quality.judges.create(T, { workflow: 'triage', nodeId: 'sort', name: 'clear', model: 'fake-judge', checks: [{ id: 'clear', question: 'Is it clear?' }], text: 'output.label' })
    await p.services.tests.setRules(T, 'triage', [{ path: 'nodes.sort.label', type: 'judge', judgeId }])
    const prop = await p.quality.proposals.propose(T, { workflow: 'triage', key: 'sort.main', model: 'fake-proposer' })
    expect(prop.comparison).toMatchObject([{ wins: 0, ties: 6, losses: 0, orderDecided: 2, warnings: ['in 2 of 6 the judge chose the same place both times, so the order decided and not the text'] }])
    await p.close()
  })

  it('rejects a proposal, and refuses ones that drop placeholders, repeat the prompt, or have no test set', async () => {
    const p = await triagePlatform()
    await expect(p.quality.proposals.propose(T, { workflow: 'triage', key: 'sort.main', model: 'fake-proposer' })).rejects.toThrow(/no test cases/)
    await withTestSet(p)
    const prop = await p.quality.proposals.propose(T, { workflow: 'triage', key: 'sort.main', model: 'fake-proposer' })
    await p.quality.proposals.reject(T, prop.id, 'dana')
    expect((await p.quality.proposals.list(T, { status: 'rejected' })).map((x) => x.id)).toEqual([prop.id])
    expect(await p.services.prompts.versions(T, 'sort.main')).toHaveLength(1)

    await expect(p.quality.proposals.propose(T, { workflow: 'triage', key: 'nope', model: 'fake-proposer' })).rejects.toThrow(/not found/)
    await p.close()
  })

  it('refuses a candidate that repeats the prompt', async () => {
    const p = await triagePlatform({ fakeModel: (req) => (req.meta?.promptKey?.startsWith('proposal:') ? { prompt: BASE_PROMPT } : qualityModel(req)) })
    await p.services.tests.createCaseFromRun(T, await runMsg(p, 'x'), { name: 'a', expected: { nodes: { sort: { label: 'other' } } } })
    await expect(p.quality.proposals.propose(T, { workflow: 'triage', key: 'sort.main', model: 'fake-proposer' })).rejects.toThrow(/same prompt/)
    await p.close()
  })

  it('refuses a candidate that loses a placeholder', async () => {
    const p = await triagePlatform({ fakeModel: (req) => (req.meta?.promptKey?.startsWith('proposal:') ? { prompt: 'Classify the message.' } : qualityModel(req)) })
    await p.services.tests.createCaseFromRun(T, await runMsg(p, 'x'), { name: 'a', expected: { nodes: { sort: { label: 'other' } } } })
    await expect(p.quality.proposals.propose(T, { workflow: 'triage', key: 'sort.main', model: 'fake-proposer' })).rejects.toThrow(/drops placeholders.*\{\{text\}\}/)
    await p.close()
  })
})

describe('failure clustering', () => {
  it('groups failed and corrected runs by cause, worst first, with example runs', async () => {
    const p = await triagePlatform()
    const runs = await reviewedRuns(p)
    const f = [await runMsg(p, 'EXPLODE 17', 'acme'), await runMsg(p, 'EXPLODE 23', 'acme'), await runMsg(p, 'EXPLODE 5', 'globex')]
    const t = [await runMsg(p, 'TIMEOUT a', 'globex'), await runMsg(p, 'TIMEOUT b', 'globex')]
    for (const id of [...f, ...t]) expect((await p.services.runs.get(T, id))!.run.status).toBe('failed')

    const out = await p.quality.clusters.clusters(T, { workflow: 'triage', days: 7 })
    expect(out.runs).toBe(11)
    expect(out.problemRuns).toBe(7)
    const [a, b, c, d] = out.clusters
    expect(a).toMatchObject({ kind: 'failed', cause: 'cannot read message N', nodeId: 'sort', count: 3 })
    expect(a.share).toBeCloseTo(3 / 11)
    expect(a.exampleRuns).toHaveLength(3)
    expect(f).toEqual(expect.arrayContaining(a.exampleRuns))
    expect(a.features.customer[0]).toEqual({ value: 'acme', count: 2 })
    expect(b).toMatchObject({ kind: 'failed', cause: 'upstream timeout after N s', count: 2 })
    expect(t).toEqual(expect.arrayContaining(b.exampleRuns))
    // corrected runs: one rejected, one edited; the approved ones are not problems
    expect([c, d].map((x) => `${x.kind}:${x.cause}`).sort()).toEqual(['corrected:decision rejected', 'corrected:edited label'])
    expect([c, d].flatMap((x) => x.exampleRuns).sort()).toEqual([runs.r3, runs.r6].sort())
    expect(out.clusters.map((x) => x.count)).toEqual([3, 2, 1, 1])
    await p.close()
  })

  it('leaves out old runs, replays and other workflows', async () => {
    const p = await triagePlatform()
    const id = await runMsg(p, 'EXPLODE 1')
    await p.root.forTenant(T).query(`update runs set created_at = now() - interval '30 days' where id = $1`, [id])
    expect((await p.quality.clusters.clusters(T, { workflow: 'triage', days: 14 })).clusters).toEqual([])
    expect((await p.quality.clusters.clusters(T, { workflow: 'triage', days: 60 })).clusters).toHaveLength(1)
    expect((await p.quality.clusters.clusters(T, { workflow: 'other' })).clusters).toEqual([])
    await review(p, id, { decision: 'approved' })
    await p.close()
  })

  it('normalises errors so ids and numbers do not split a cause', () => {
    expect(errorSignature('order 4411 not found at https://x.test/a?b=1')).toBe(errorSignature('order 9 not found at https://y.test/zzz'))
    expect(errorSignature('whatever', 'policy_blocked')).toBe('policy_blocked')
    expect(errorSignature(null)).toBe('unknown error')
  })
})
