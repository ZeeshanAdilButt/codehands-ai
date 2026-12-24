import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeHttp, FileVault, FixedClock } from '@ap/adapters'
import { MemoryMailer } from '@ap/quality'
import { deploy, T } from './helpers.ts'
import { review, runMsg, triagePlatform, TRIAGE_YAML } from './quality-helpers.ts'

const NOW = new Date('2026-11-15T12:00:00Z')
/** A rule with its own Slack address needs a vault that can store it. */
const vault = () => new FileVault({ file: join(mkdtempSync(join(tmpdir(), 'alerts-')), 'v.json') })

async function twoBundles(o: { goodRuns?: number; badFails?: number } = {}) {
  const clock = new FixedClock(new Date(NOW))
  const mailer = new MemoryMailer()
  const http = new FakeHttp().on('POST', '/services/T000/B000/xyz', () => ({ status: 200, headers: {}, body: 'ok' }))
  const p = await triagePlatform({ qualityClock: clock, alertMailer: mailer, alertHttp: http, vault: vault() })
  const a = (await p.services.deployments.labels(T, 'triage')).live.bundleId
  for (let i = 0; i < (o.goodRuns ?? 6); i++) await runMsg(p, `refund ${i}`)
  const b = await deploy(p, TRIAGE_YAML)
  for (let i = 0; i < 6; i++) await runMsg(p, i < (o.badFails ?? 3) ? `EXPLODE ${i}` : `refund ${i}`)
  return { p, a, b: b.id, clock, mailer, http }
}
const live = async (p: Awaited<ReturnType<typeof triagePlatform>>) => (await p.services.deployments.labels(T, 'triage')).live.bundleId

describe('alerts', () => {
  it('fires on a success drop against the previous bundle, to console, email and Slack', async () => {
    const { p, b, mailer, http } = await twoBundles()
    const slack = 'https://hooks.slack.test/services/T000/B000/xyz'
    const id = await p.quality.alerts.createRule(T, { workflow: 'triage', type: 'success_drop', channels: [{ kind: 'console' }, { kind: 'email', to: ['ops@example.test'] }, { kind: 'slack', url: slack }] })
    const fired = await p.quality.alerts.evaluate(T)
    expect(fired).toHaveLength(1)
    expect(fired[0]).toMatchObject({ ruleId: id, type: 'success_drop', workflow: 'triage' })
    expect(fired[0].message).toMatch(/50% on the live bundle.*100% on the previous/)
    expect(fired[0].delivery.map((d) => d.ok)).toEqual([true, true, true])
    expect(mailer.outbox).toHaveLength(1)
    expect(mailer.outbox[0].to).toEqual(['ops@example.test'])
    expect(mailer.outbox[0].subject).toContain('success_drop')
    expect(http.requests).toHaveLength(1)
    expect((http.requests[0].body as any).text).toContain('success_drop')
    // default is no automatic rollback
    expect(await live(p)).toBe(b)
    expect((await p.quality.alerts.list(T))[0]).toMatchObject({ type: 'success_drop', rolledBackTo: null, acknowledged: false })
    // the webhook is a secret: the rule list never shows the whole url
    expect(JSON.stringify(await p.quality.alerts.rules(T))).not.toContain('xyz')
    await p.close()
  })

  it('stays quiet inside the cool-down, fires again after it, and a person can acknowledge', async () => {
    const { p, clock } = await twoBundles()
    await p.quality.alerts.createRule(T, { workflow: 'triage', type: 'success_drop', cooldownMinutes: 60 })
    expect(await p.quality.alerts.evaluate(T)).toHaveLength(1)
    expect(await p.quality.alerts.evaluate(T)).toHaveLength(0)
    clock.advance(30 * 60_000)
    expect(await p.quality.alerts.evaluate(T)).toHaveLength(0)
    clock.advance(31 * 60_000)
    const again = await p.quality.alerts.evaluate(T)
    expect(again).toHaveLength(1)
    await p.quality.alerts.acknowledge(T, again[0].id)
    expect(await p.quality.alerts.list(T, { open: true })).toHaveLength(1)
    await p.close()
  })

  it('does not fire when the drop is small or there are too few runs', async () => {
    const { p } = await twoBundles({ badFails: 0 })
    await p.quality.alerts.createRule(T, { workflow: 'triage', type: 'success_drop' })
    expect(await p.quality.alerts.evaluate(T)).toEqual([])
    await p.close()
    const few = await twoBundles({ goodRuns: 2 })
    await few.p.quality.alerts.createRule(T, { workflow: 'triage', type: 'success_drop', params: { minRuns: 5 } })
    expect(await few.p.quality.alerts.evaluate(T)).toEqual([])
    await few.p.close()
  })

  it('rolls the live bundle back only when the rule asks for it', async () => {
    const { p, a, b } = await twoBundles()
    await expect(p.quality.alerts.createRule(T, { type: 'success_drop', autoRollback: true })).rejects.toThrow(/name its workflow/)
    await expect(p.quality.alerts.createRule(T, { workflow: 'triage', type: 'review_waiting', autoRollback: true })).rejects.toThrow(/only success_drop and time_doubling/)
    await p.quality.alerts.createRule(T, { workflow: 'triage', type: 'success_drop' })
    await p.quality.alerts.evaluate(T)
    expect(await live(p)).toBe(b)
    await p.quality.alerts.createRule(T, { workflow: 'triage', type: 'success_drop', autoRollback: true })
    const fired = await p.quality.alerts.evaluate(T)
    expect(fired).toHaveLength(1)
    expect(fired[0].rolledBackTo).toBe(a)
    expect(fired[0].message).toContain('rolled back')
    expect(await live(p)).toBe(a)
    const audit = await p.services.admin.audit(T)
    expect(audit.some((x) => x.action === 'rollback' && x.actor.startsWith('alert:'))).toBe(true)
    await p.close()
  })

  it('fires when a box takes twice as long as on the previous bundle', async () => {
    const { p, a, b } = await twoBundles({ badFails: 0 })
    const db = p.root.forTenant(T)
    await db.query('delete from rollups_hourly') // real runs wrote some; this test sets exact numbers
    const ins = (bundle: string, ok: number, ms: number) => db.query(`insert into rollups_hourly (tenant_id, workflow, bundle_id, node_id, hour, runs, ok, ms_total) values ($1,'triage',$2,'sort','2026-11-15T10:00:00Z',$3,$3,$4) on conflict (tenant_id, workflow, bundle_id, node_id, hour) do update set ok = excluded.ok, runs = excluded.runs, ms_total = excluded.ms_total`, [T, bundle, ok, ms])
    await ins(a, 10, 1000)
    await ins(b, 10, 1500)
    await p.quality.alerts.createRule(T, { workflow: 'triage', type: 'time_doubling' })
    expect(await p.quality.alerts.evaluate(T)).toEqual([])
    await ins(b, 10, 2600)
    const f = await p.quality.alerts.evaluate(T)
    expect(f).toHaveLength(1)
    expect(f[0].message).toMatch(/step "sort" now takes 260 ms.*2\.6 times the 100 ms/)
    await p.close()
  })

  it('fires when a review waits too long and when a connection keeps failing', async () => {
    const { p, clock } = await twoBundles({ badFails: 0 })
    const run = await runMsg(p, 'hello')
    await review(p, run, null, { askedAt: new Date(NOW.getTime() - 30 * 3600_000) })
    await review(p, run, null, { askedAt: new Date(NOW.getTime() - 1 * 3600_000), node: 'other' })
    await p.quality.alerts.createRule(T, { type: 'review_waiting', params: { hours: 24 } })
    const f1 = await p.quality.alerts.evaluate(T)
    expect(f1).toHaveLength(1)
    expect(f1[0].message).toMatch(/triage: 1 review\(s\) have waited more than 24 hours/)

    const db = p.root.forTenant(T)
    for (let i = 0; i < 3; i++) await db.query(`insert into events (tenant_id, run_id, seq, type, node_id, ts, data) values ($1,$2,$3,'call.http','sort',$4,$5::jsonb)`, [T, run, 500 + i, NOW.toISOString(), JSON.stringify({ name: 'erp-api', error: 'ECONNRESET' })])
    await db.query(`insert into events (tenant_id, run_id, seq, type, node_id, ts, data) values ($1,$2,600,'call.http','sort',$3,$4::jsonb)`, [T, run, NOW.toISOString(), JSON.stringify({ name: 'other-api', error: 'x' })])
    await p.quality.alerts.createRule(T, { workflow: 'triage', type: 'connection_failures', params: { count: 3, windowMinutes: 60 } })
    const f2 = await p.quality.alerts.evaluate(T)
    expect(f2).toHaveLength(1)
    expect(f2[0].message).toMatch(/connection "erp-api" failed 3 times.*ECONNRESET/)
    // an hour later the failures are outside the window
    clock.advance(2 * 3600_000)
    await db.query(`delete from alerts`)
    expect((await p.quality.alerts.evaluate(T)).every((x) => x.type !== 'connection_failures')).toBe(true)
    await p.close()
  })

  it('reports a failed delivery without losing the alert', async () => {
    const { p } = await twoBundles()
    await p.quality.alerts.createRule(T, { workflow: 'triage', type: 'success_drop', channels: [{ kind: 'slack', url: 'https://hooks.slack.test/nowhere' }, { kind: 'console' }] })
    const f = await p.quality.alerts.evaluate(T)
    expect(f[0].delivery[0]).toMatchObject({ channel: 'slack', ok: false })
    expect(f[0].delivery[1]).toMatchObject({ channel: 'console', ok: true })
    expect(await p.quality.alerts.list(T)).toHaveLength(1)
    await expect(p.quality.alerts.createRule(T, { type: 'success_drop', channels: [{ kind: 'slack', url: 'http://insecure' }] })).rejects.toThrow(/https/)
    await expect(p.quality.alerts.createRule(T, { type: 'success_drop', channels: [{ kind: 'email', to: ['nope'] }] })).rejects.toThrow(/valid addresses/)
    await p.close()
  })
})
