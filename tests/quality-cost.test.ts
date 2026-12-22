import { describe, it, expect } from 'vitest'
import { FixedClock } from '@ap/adapters'
import { T } from './helpers.ts'
import { runMsg, triagePlatform } from './quality-helpers.ts'

const NOW = new Date('2026-11-15T12:00:00Z')

async function withSpend() {
  const clock = new FixedClock(new Date(NOW))
  const p = await triagePlatform({ qualityClock: clock })
  await p.services.admin.upsertModel(T, { name: 'fake-sort', provider: 'fake', inputPerMTok: 2000, outputPerMTok: 8000 })
  const ids = [await runMsg(p, 'refund please', 'acme'), await runMsg(p, 'hello there', 'acme'), await runMsg(p, 'chargeback dispute', 'globex')]
  await p.root.forTenant(T).query(`update runs set created_at = '2026-11-15T09:00:00Z' where id = any($1::text[])`, [[ids[0], ids[1]]])
  // one run from earlier in the month, one from last month
  await p.root.forTenant(T).query(`update runs set created_at = '2026-11-03T10:00:00Z' where id = $1`, [ids[2]])
  const old = await runMsg(p, 'refund old', 'acme')
  await p.root.forTenant(T).query(`update runs set created_at = '2026-10-20T10:00:00Z' where id = $1`, [old])
  return { p, clock, ids, old }
}

describe('cost dashboard', () => {
  it('adds up per run, box, model, client, workflow and day, and the totals agree', async () => {
    const { p, ids, old } = await withSpend()
    const d = await p.quality.costs.dashboard(T, { from: new Date('2026-11-01T00:00:00Z'), to: NOW })
    expect(d.total.runs).toBe(3)
    expect(d.total.costUsd).toBeGreaterThan(0)
    expect(d.total.perRunUsd).toBeCloseTo(d.total.costUsd / 3, 5)
    const sum = (xs: { costUsd: number }[]) => xs.reduce((a, x) => a + x.costUsd, 0)
    for (const part of [d.perDay, d.perBox, d.perModel, d.perClient, d.perWorkflow, d.topRuns]) expect(sum(part)).toBeCloseTo(d.total.costUsd, 5)
    expect(d.perBox).toMatchObject([{ workflow: 'triage', nodeId: 'sort', visits: 3 }, { nodeId: 'start', costUsd: 0 }])
    expect(d.perModel).toMatchObject([{ model: 'fake-sort', calls: 3 }])
    expect(d.perClient.map((c) => c.client).sort()).toEqual(['acme', 'globex'])
    expect(d.perDay.map((x) => x.day)).toEqual(['2026-11-03', expect.stringMatching(/^2026-1[12]-/)])
    expect(d.topRuns[0].costUsd).toBeGreaterThanOrEqual(d.topRuns[1].costUsd)
    expect(d.topRuns.map((r) => r.runId)).not.toContain(old)
    expect(ids).toHaveLength(3)

    const acme = await p.quality.costs.dashboard(T, { from: new Date('2026-11-01T00:00:00Z'), to: NOW, customer: 'acme' })
    expect(acme.total.runs).toBe(2)
    expect((await p.quality.costs.dashboard(T, { from: new Date('2026-10-01T00:00:00Z'), to: NOW })).total.runs).toBe(4)
    await p.close()
  })

  it('leaves replays out unless asked', async () => {
    const { p, ids } = await withSpend()
    await p.engine.replay({ tenantId: T, sourceRunId: ids[0], useBundlePrompts: true })
    const from = new Date('2026-11-01T00:00:00Z')
    expect((await p.quality.costs.dashboard(T, { from, to: new Date(Date.now() + 60_000) })).total.runs).toBe(3)
    expect((await p.quality.costs.dashboard(T, { from, to: new Date(Date.now() + 60_000), includeReplays: true })).total.runs).toBe(4)
    await p.close()
  })
})

describe('budgets with warnings', () => {
  it('goes ok, warning, exceeded by what was spent this period, per tenant, workflow and client', async () => {
    const { p } = await withSpend()
    const c = p.quality.costs
    const day = (await c.dashboard(T, { from: new Date('2026-11-15T00:00:00Z'), to: NOW })).total.costUsd // today: two runs
    expect(day).toBeGreaterThan(0)
    await c.setBudget(T, { scope: 'tenant', period: 'day', maxCostUsd: day * 10 })
    await c.setBudget(T, { scope: 'tenant', period: 'month', maxCostUsd: day * 100, warnPercent: 50 })
    const wf = await c.setBudget(T, { scope: 'workflow', scopeRef: 'triage', period: 'day', maxCostUsd: day * 1.1, warnPercent: 80 })
    await c.setBudget(T, { scope: 'client', scopeRef: 'acme', period: 'day', maxCostUsd: day / 2 })
    const by = (st: Awaited<ReturnType<typeof c.budgetStatus>>) => Object.fromEntries(st.map((b) => [`${b.scope}:${b.scopeRef ?? ''}:${b.period}`, b]))
    let st = by(await c.budgetStatus(T))
    expect(st['tenant::day'].state).toBe('ok')
    expect(st['tenant::month'].state).toBe('ok')
    expect(st['workflow:triage:day']).toMatchObject({ state: 'warning', warnPercent: 80 })
    expect(st['workflow:triage:day'].message).toMatch(/workflow "triage" has spent .* this day \(91%\)/)
    expect(st['client:acme:day'].state).toBe('exceeded')
    // setting the same budget again changes it instead of adding another
    expect(await c.setBudget(T, { scope: 'workflow', scopeRef: 'triage', period: 'day', maxCostUsd: day * 100 })).toBe(wf)
    st = by(await c.budgetStatus(T))
    expect(st['workflow:triage:day'].state).toBe('ok')
    expect(await c.budgetStatus(T)).toHaveLength(4)
    await expect(c.setBudget(T, { scope: 'client', period: 'day', maxCostUsd: 1 })).rejects.toThrow(/needs scopeRef/)
    await expect(c.setBudget(T, { scope: 'tenant', period: 'day', maxCostUsd: 0 })).rejects.toThrow(/above zero/)
    await c.removeBudget(T, wf)
    expect(await c.budgetStatus(T)).toHaveLength(3)
    await p.close()
  })

  it('a warning becomes an alert through a budget rule', async () => {
    const { p } = await withSpend()
    const day = (await p.quality.costs.dashboard(T, { from: new Date('2026-11-15T00:00:00Z'), to: NOW })).total.costUsd
    await p.quality.costs.setBudget(T, { scope: 'tenant', period: 'day', maxCostUsd: day * 1.2, warnPercent: 80 })
    await p.quality.alerts.createRule(T, { type: 'budget' })
    const f = await p.quality.alerts.evaluate(T)
    expect(f).toHaveLength(1)
    expect(f[0]).toMatchObject({ type: 'budget' })
    expect(f[0].message).toMatch(/tenant has spent .* of .* USD this day/)
    await p.close()
  })
})

describe('cost estimate from a test set', () => {
  it('uses the recorded runs, projects per day and month, and answers what-if for another model', async () => {
    const { p, ids } = await withSpend()
    const names = ['a', 'b', 'c']
    for (const [i, r] of ids.entries()) await p.services.tests.createCaseFromRun(T, r, { name: names[i], expected: { nodes: { sort: { label: i === 2 ? 'refund' : 'other' } } } })
    const e = await p.quality.costs.estimate(T, { workflow: 'triage', runsPerDay: 200 })
    expect(e.basedOnCases).toBe(3)
    expect(e.perRunUsd).toBeGreaterThan(0)
    expect(e.perBox).toHaveLength(2) // trigger box and sort box
    expect(e.perBox[0].nodeId).toBe('sort')
    expect(e.perDayUsd).toBeCloseTo(e.perRunUsd * 200, 2)
    expect(e.perMonthUsd).toBeCloseTo(e.perRunUsd * 200 * 30, 1)
    expect(e.p90PerRunUsd).toBeGreaterThanOrEqual(e.perRunUsd)

    const big = await p.quality.costs.estimate(T, { workflow: 'triage', model: 'big-model', prices: { 'big-model': { inputPerMTok: 20000, outputPerMTok: 80000 } } })
    expect(big.perRunUsd / e.perRunUsd).toBeCloseTo(10, 0)
    await expect(p.quality.costs.estimate(T, { workflow: 'triage', model: 'nope' })).rejects.toThrow(/no price for model/)
    await expect(p.quality.costs.estimate(T, { workflow: 'empty' })).rejects.toThrow(/no test cases/)
    await p.close()
  })

  it('says so when the recorded model was free', async () => {
    const p = await triagePlatform()
    const r = await runMsg(p, 'refund')
    await p.services.tests.createCaseFromRun(T, r, { name: 'a', expected: { nodes: { sort: { label: 'refund' } } } })
    const e = await p.quality.costs.estimate(T, { workflow: 'triage' })
    expect(e.perRunUsd).toBe(0)
    expect(e.note).toMatch(/Models table/)
    await p.close()
  })
})
