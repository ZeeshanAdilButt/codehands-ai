/** Screens and timers look at the newest part of history only, so they do not slow down as it grows. */
import { describe, expect, it } from 'vitest'
import { MemoryMailer } from '@ap/adapters'
import { library } from '@ap/components'
import { basicLib, deploy, manual, miniPlatform, T } from './helpers.ts'

const DOUBLE = `
workflow: w
nodes:
  start: { use: triggers/manual }
  d: { use: code/double, in: { n: $.trigger.n } }
edges:
  - start -> d
`

describe('old history is not read over and over', () => {
  it('compares the newest 500 ended runs of each bundle', async () => {
    const p = await miniPlatform(basicLib)
    const before = await deploy(p, DOUBLE)
    const now = await deploy(p, DOUBLE.replace('$.trigger.n', '2'))
    const runs = (bundle: string, status: string, n: number, days: number) =>
      p.root.query(`insert into runs (id, tenant_id, workflow, bundle_id, status, trigger_kind, created_at) select $1 || '-' || $3 || '-' || x, $2, 'w', $1, $3, 'api', now() - interval '${days} days' - x * interval '1 second' from generate_series(1, ${n}) x`, [bundle, T, status])
    await runs(before.id, 'finished', 20, 30)
    await runs(now.id, 'finished', 500, 1)
    await runs(now.id, 'failed', 200, 10)
    expect((await p.services.monitoring.alerts(T)).map((a) => a.type)).not.toContain('success_rate_drop')
    await p.quality.alerts.createRule(T, { type: 'success_drop', workflow: 'w' })
    await p.quality.alerts.evaluate(T)
    expect(await p.root.query('select id from alerts')).toEqual([])
    await p.close()
  })

  it('a second notice pass claims nothing, and a new review is still told', async () => {
    const mailer = new MemoryMailer()
    const p = await miniPlatform([manual, ...library], { mailer })
    await deploy(p, `
workflow: asks
nodes:
  start: { use: triggers/manual }
  desk: { use: reviews/person, in: { data: $.trigger } }
edges:
  - start -> desk
`)
    const ask = async () => {
      const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'asks', input: {}, triggerKind: 'api' })
      await p.engine.process(T, runId)
    }
    await p.reviewNotices.save(T, { enabled: true, emails: ['desk@example.test'] })
    await ask()
    expect((await p.reviewNotices.send(T)).sent).toBe(1)
    const seen: string[] = []
    const forTenant = p.root.forTenant.bind(p.root)
    p.root.forTenant = (t) => {
      const db = forTenant(t)
      return { ...db, query: (sql, params) => (seen.push(sql), db.query(sql, params)) } as typeof db
    }
    expect((await p.reviewNotices.send(T)).sent).toBe(0)
    expect(seen.filter((s) => s.includes('insert into review_notices'))).toEqual([])
    await ask()
    expect((await p.reviewNotices.send(T)).sent).toBe(1)
    await p.close()
  })

  it('counts run choices and prompt numbers over the last 90 days', async () => {
    const p = await miniPlatform(basicLib)
    const run = (id: string, days: number) => p.root.query(`insert into runs (id, tenant_id, workflow, status, trigger_kind, customer, created_at) values ($1,$2,$1,'finished','api',$1, now() - interval '${days} days')`, [id, T])
    await run('recent', 89)
    await run('older', 91)
    const found = await p.services.runs.search(T)
    expect([found.workflows, found.customers]).toEqual([[{ value: 'recent', runs: 1 }], [{ value: 'recent', runs: 1 }]])
    expect(found.total).toBe(2)

    const v = await p.services.prompts.addVersion(T, 'k', 'text')
    for (const id of ['recent', 'older']) await p.root.query(`insert into node_runs (id, tenant_id, run_id, node_id, visit, attempt, status, prompt_versions, started_at) values ($2,$1,$2,'d',1,1,'ok',$3::jsonb, now())`, [T, id, JSON.stringify([v.id])])
    expect((await p.services.prompts.metrics(T))[0].versions[0].runs).toBe(1)
    await p.close()
  })

  it('looks back at most 90 days for failures, at the newest 2,000, without loading their input', async () => {
    const p = await miniPlatform(basicLib)
    const failed = (prefix: string, n: number, days: number) =>
      p.root.query(`insert into runs (id, tenant_id, workflow, status, trigger_kind, input, error, created_at) select $1 || x, $2, 'w', 'failed', 'api', jsonb_build_object('attachments', jsonb_build_array('a'), 'text', repeat('x', 2000)), 'broken', now() - interval '${days} days' - x * interval '1 second' from generate_series(1, ${n}) x`, [prefix, T])
    await failed('old', 3, 120)
    await failed('new', 2001, 1)
    const out = await p.quality.clusters.clusters(T, { workflow: 'w', days: 1000 })
    expect(out.clusters).toHaveLength(1)
    expect(out.clusters[0].count).toBe(2000)
    expect(out.clusters[0].features).toMatchObject({ size: [{ value: 'medium input', count: 2000 }], attachments: [{ value: 'one attachment', count: 2000 }] })
    expect(Date.parse(out.window.to) - Date.parse(out.window.from)).toBe(90 * 86_400_000)
    await p.close()
  })
})
