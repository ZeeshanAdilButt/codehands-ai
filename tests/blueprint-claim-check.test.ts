import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { combinedFakeModel, platformFor, runBlueprintCase, runBlueprintTests, seedBlueprint, type Platform } from '@ap/control-api'
import claims from '../blueprints/claim-check/index.ts'
import { blueprints } from '../blueprints/index.ts'

let p: Platform
const T = 'demo'
const run = (name: string) => runBlueprintCase(p, claims, T, claims.cases.find((c) => c.name.startsWith(name))!)
const checked = async (runId: string) => (await p.services.runs.get(T, runId))!.events.find((e) => e.type === 'node.finished' && e.nodeId === 'check')!.data.output as {
  points: { passage: string; quote: string; note: string }[]; look: string[]; passages: { id: string; heading?: string; text: string }[]
}

beforeAll(async () => {
  p = await platformFor(claims)
  await seedBlueprint(p, claims, T)
}, 120000)
afterAll(() => p.close())

describe('claim check blueprint', () => {
  it('passes its own cases in a fresh engine', async () => {
    const r = await runBlueprintTests(claims)
    expect(r.results.filter((x) => !x.ok).map((x) => `${x.name}: ${x.problems.join('; ')}`)).toEqual([])
    expect(r.total).toBe(claims.cases.length)
  }, 120000)

  it('has no chat: no assistant is made and no box of one is used', async () => {
    expect(await p.assistants.list(T)).toEqual([])
    expect(claims.componentsUsed).not.toContain('agents/assistant')
    expect(claims.componentsUsed).not.toContain('triggers/chat')
  })

  it('finds the right document for every bench question it can answer, and nothing for the two it cannot', async () => {
    const r = await p.knowledge.bench(T, 'claim-rules', { a: {}, b: {}, by: 'test' })
    expect(r.a).toMatchObject({ answerable: 7, unanswerable: 2, recall: 1 })
    for (const q of claims.knowledge[0]!.questions.filter((x) => !x.documents.length)) {
      const found = await p.knowledge.reader({ tenantId: T, workflow: 'claim-check', nodeId: 'find' }).search('claim-rules', q.question)
      expect(found.passages, q.question).toEqual([])
    }
  })

  it('asks a person about every claim, and waits', async () => {
    const r = await run('a meal on a trip')
    expect(r.status).toBe('waiting')
    const review = (await p.services.runs.openReviews(T)).find((x) => x.runId === r.runId)!
    expect(review.question).toMatch(/the finance lead/)
    expect(review.question).toMatch(/above 35 dollars/)
  })

  it('shows the reviewer the words of each rule it names, from a passage the search really found', async () => {
    const r = await run('a meal on a trip')
    const out = await checked(r.runId)
    expect(out.points.length).toBeGreaterThan(0)
    for (const point of out.points) expect(out.passages.find((x) => x.id === point.passage)!.text).toContain(point.quote)
    expect(out.passages.map((x) => x.heading)).toContain('Meals > EX-3.1 Meals on a work trip')
  })

  it('sends back a quote that is not in the rules', async () => {
    const r = await run('a quote that is not in the rules')
    const view = (await p.services.runs.get(T, r.runId))!
    expect(String(view.events.find((e) => e.type === 'node.retried' && e.nodeId === 'check')?.data.error)).toMatch(/is not in the passage/)
    expect(JSON.stringify((await checked(r.runId)).points)).not.toContain('without a limit')
  })

  it('plays its own prompt beside the models of every other blueprint, as the console hosts them', async () => {
    const all = await platformFor(claims, { fakeModel: combinedFakeModel(blueprints.map((b) => b.fakeModel)) })
    try {
      await seedBlueprint(all, claims, T)
      const bad: string[] = []
      for (const c of claims.cases) bad.push(...(await runBlueprintCase(all, claims, T, c)).problems.map((x) => `${c.name}: ${x}`))
      expect(bad).toEqual([])
    } finally {
      await all.close()
    }
  }, 120000)

  it('does not ask a model when no rule was found', async () => {
    const before = p.fake.calls.length
    const c = claims.cases.find((x) => x.name.startsWith('a claim with no rule'))!
    await runBlueprintCase(p, claims, T, { ...c, name: 'the same again', input: { ...(c.input as object), claimId: 'C-105' } })
    expect(p.fake.calls.length).toBe(before)
  })
})
