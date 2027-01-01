import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { combinedFakeModel, platformFor, runBlueprintCase, runBlueprintTests, seedBlueprint, type Platform } from '@ap/control-api'
import staff from '../blueprints/staff-policy-assistant/index.ts'
import { blueprints } from '../blueprints/index.ts'

let p: Platform
const T = 'demo'
const run = (name: string) => runBlueprintCase(p, staff, T, staff.cases.find((c) => c.name.startsWith(name))!)
/** Searching the way a run of one workflow would. */
const search = (question: string, workflow = 'staff-policy-assistant') => p.knowledge.reader({ tenantId: T, workflow, nodeId: 'answer' }).search('staff-policies', question)

beforeAll(async () => {
  p = await platformFor(staff)
  await seedBlueprint(p, staff, T)
}, 120000)
afterAll(() => p.close())

describe('staff policy assistant blueprint', () => {
  it('passes its own cases in a fresh engine', async () => {
    const r = await runBlueprintTests(staff)
    expect(r.results.filter((x) => !x.ok).map((x) => `${x.name}: ${x.problems.join('; ')}`)).toEqual([])
    expect(r.total).toBe(staff.cases.length)
  }, 120000)

  it('finds the right document for every bench question it can answer, and nothing for the two it cannot', async () => {
    const r = await p.knowledge.bench(T, 'staff-policies', { a: {}, b: {}, by: 'test' })
    expect(r.a).toMatchObject({ answerable: 9, unanswerable: 2, recall: 1, mrr: 1 })
    const none = staff.knowledge[0]!.questions.filter((q) => !q.documents.length)
    for (const q of none) {
      expect((await search(q.question)).passages, q.question).toEqual([])
    }
  })

  it('finds a quoted clause by its exact words', async () => {
    const found = await search('What does "WT-3" say?')
    expect(found.passages[0]!.heading).toBe('Work trips > WT-3 Meals on a trip')
    expect(Object.keys(found.passages[0]!.by)).toContain('exact')
  })

  it('keeps the policies to its own workflow, and off the routes for other products', async () => {
    const base = await p.knowledge.get(T, 'staff-policies')
    expect(base).toMatchObject({ api: false, access: { workflows: ['staff-policy-assistant'] } })
    expect((await p.assistants.get(T, 'policy-desk')).settings).toMatchObject({ api: false, show: { customer: 'none', admin: 'full' } })
    await expect(search('leave', 'another-workflow')).rejects.toThrow()
  })

  it('plays its own turns beside the models of every other blueprint, as the console hosts them', async () => {
    const all = await platformFor(staff, { fakeModel: combinedFakeModel(blueprints.map((b) => b.fakeModel)) })
    try {
      await seedBlueprint(all, staff, T)
      const bad: string[] = []
      for (const c of staff.cases) bad.push(...(await runBlueprintCase(all, staff, T, c)).problems.map((x) => `${c.name}: ${x}`))
      expect(bad).toEqual([])
    } finally {
      await all.close()
    }
  }, 120000)

  it('shows the asker no source, mark or score, while the admin view of the same turn has them', async () => {
    const r = await run('a question the policies answer')
    const shown = JSON.stringify(r.chat!.customer)
    for (const hidden of ['sources', 'match', 'steps', 'cost', 'runId', 'Leave is not booked until']) expect(shown).not.toContain(hidden)
    expect(r.chat!.customer.text).not.toMatch(/\[\d/)
    expect(r.chat!.admin.text).toMatch(/\[\d+\]/)
    expect(r.chat!.admin.sources!.length).toBeGreaterThan(0)
  })
})
