import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { platformFor, runBlueprintCase, runBlueprintTests, seedBlueprint, type Platform } from '@ap/control-api'
import staff from '../blueprints/staff-policy-assistant/index.ts'

let p: Platform
const T = 'demo'
const run = (name: string) => runBlueprintCase(p, staff, T, staff.cases.find((c) => c.name.startsWith(name))!)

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
    expect(r.a).toMatchObject({ answerable: 8, unanswerable: 2, recall: 1 })
    const none = staff.knowledge[0]!.questions.filter((q) => !q.documents.length)
    for (const q of none) {
      const found = await p.knowledge.reader({ tenantId: T, workflow: 'staff-policy-assistant' }).search('staff-policies', q.question)
      expect(found.passages, q.question).toEqual([])
    }
  })

  it('finds a quoted clause by its exact words', async () => {
    const found = await p.knowledge.reader({ tenantId: T, workflow: 'staff-policy-assistant' }).search('staff-policies', 'What does "WT-3" say?')
    expect(found.passages[0]!.heading).toBe('Work trips > WT-3 Meals on a trip')
    expect(Object.keys(found.passages[0]!.by)).toContain('exact')
  })

  it('keeps the policies to its own workflow, and off the routes for other products', async () => {
    const base = await p.knowledge.get(T, 'staff-policies')
    expect(base).toMatchObject({ api: false, access: { workflows: ['staff-policy-assistant'] } })
    expect((await p.assistants.get(T, 'policy-desk')).settings).toMatchObject({ api: false, show: { customer: 'none', admin: 'full' } })
    await expect(p.knowledge.reader({ tenantId: T, workflow: 'another-workflow' }).search('staff-policies', 'leave')).rejects.toThrow()
  })

  it('shows the asker no source, mark or score, while the admin view of the same turn has them', async () => {
    const r = await run('a question the policies answer')
    const shown = JSON.stringify(r.chat!.customer)
    for (const hidden of ['sources', 'match', 'steps', 'cost', 'runId', 'Leave is not booked until']) expect(shown).not.toContain(hidden)
    expect(r.chat!.customer.text).not.toMatch(/\[\d/)
    expect(r.chat!.admin.text).toMatch(/\[\d+\]/)
    expect(r.chat!.admin.sources!.length).toBeGreaterThan(0)
  })
})
