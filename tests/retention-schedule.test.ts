import { describe, it, expect, afterEach } from 'vitest'
import { createApp, startTimers, type Platform } from '@ap/control-api'
import { T, deploy, double, manual, miniPlatform, runOnce } from './helpers.ts'

const WF = `
workflow: double-it
nodes:
  start: { use: triggers/manual }
  twice: { use: code/double, in: { n: $.trigger.n } }
edges:
  - start -> twice
`

let p: Platform
afterEach(() => p?.close())

async function setup() {
  p = await miniPlatform([manual, double], { log: { info() {}, warn() {}, error() {} } })
  await deploy(p, WF)
  return p
}
/** A finished run that ended `days` ago. */
async function oldRun(days: number): Promise<string> {
  const { run } = await runOnce(p, 'double-it', { n: 1 })
  await p.root.forTenant(T).query(`update runs set finished_at = now() - ($2 || ' days')::interval where id = $1`, [run.id, String(days)])
  return run.id
}
const input = async (id: string) => (await p.services.runs.get(T, id))!.run.input
const audit = async (action: string) => (await p.services.admin.audit(T)).filter((a) => a.action === action)

describe('how long run data is kept', () => {
  it('removes nothing on a schedule until an owner has turned it on', async () => {
    await setup()
    const id = await oldRun(400)
    expect(await p.services.retention.settings(T)).toMatchObject({ enabled: false, fullDays: 30, keptDays: 90 })
    expect(await p.services.retention.runDue(T)).toEqual({ runs: 0 })
    expect(await input(id)).toBeTruthy()
  })

  it('keeps what an owner set, refuses days that make no sense, and records who changed them', async () => {
    await setup()
    const save = (fullDays: number, keptDays: number) => p.services.retention.save(T, { enabled: true, fullDays, keptDays }, 'owner@x.test')
    for (const [f, k] of [[0, 90], [1.5, 90], [30, 29], [30, 100_000]]) await expect(save(f, k)).rejects.toThrow(/day/)
    await save(7, 14)
    await save(10, 20)
    expect(await p.services.retention.settings(T)).toMatchObject({ enabled: true, fullDays: 10, keptDays: 20, updatedBy: 'owner@x.test' })
    expect((await audit('retention.settings'))[0]).toMatchObject({ actor: 'owner@x.test', detail: { enabled: true, fullDays: 10, keptDays: 20 } })
  })

  it('removes what is past its age on schedule and writes what it removed to the audit log', async () => {
    await setup()
    const old = await oldRun(8)
    const fresh = await oldRun(6)
    await p.services.retention.save(T, { enabled: true, fullDays: 7, keptDays: 7 }, 'owner@x.test')
    expect(await p.services.retention.runDue(T)).toEqual({ runs: 1 })
    expect(await input(old)).toBeNull()
    expect(await input(fresh)).toBeTruthy()
    const [entry] = await audit('retention.purge')
    expect(entry).toMatchObject({ actor: 'system', detail: { runs: 1, files: 0, fullDays: 7, keptDays: 7, trigger: 'schedule', runIds: [old] } })
    expect((await p.services.retention.settings(T)).lastRunAt).toBeTruthy()
    // nothing left to do: no second entry
    expect(await p.services.retention.runDue(T)).toEqual({ runs: 0 })
    expect(await audit('retention.purge')).toHaveLength(1)
  })

  it('a purge a person asks for uses the saved days and their name', async () => {
    await setup()
    const id = await oldRun(8)
    await p.services.retention.save(T, { enabled: false, fullDays: 7, keptDays: 14 }, 'owner@x.test')
    expect(await p.services.retention.purge(T, { actor: 'dana@x.test' })).toEqual({ runs: 1 })
    expect(await input(id)).toBeNull()
    expect((await audit('retention.purge'))[0]).toMatchObject({ actor: 'dana@x.test', detail: { trigger: 'manual', fullDays: 7, keptDays: 14 } })
  })

  it('is run by the timers, and one workspace keeps its own setting', async () => {
    await setup()
    await p.services.admin.ensureTenant('other')
    const id = await oldRun(8)
    await p.services.retention.save(T, { enabled: true, fullDays: 7, keptDays: 7 }, 'owner@x.test')
    expect((await p.services.retention.settings('other')).enabled).toBe(false)
    const timers = startTimers(p, { retentionMs: 20 })
    for (let i = 0; i < 100 && (await input(id)); i++) await new Promise((r) => setTimeout(r, 50))
    await timers.stop()
    expect(await input(id)).toBeNull()
  })

  it('is set and read over the API, by the owner only', async () => {
    await setup()
    const app = createApp(p, { apiKey: 'svc-key' })
    const call = async (method: string, role: string, body?: unknown) => {
      const res = await app.request('/v1/retention', { method, headers: { authorization: 'Bearer svc-key', 'x-tenant-id': T, 'x-role': role, 'x-actor': 'olive', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
      return { status: res.status, body: (await res.json()) as any }
    }
    expect((await call('PUT', 'agency-builder', { enabled: true, fullDays: 7, keptDays: 14 })).status).toBe(403)
    expect((await call('PUT', 'agency-owner', { enabled: true, fullDays: 30, keptDays: 7 })).status).toBe(400)
    expect((await call('PUT', 'agency-owner', { enabled: true, fullDays: 7, keptDays: 14 })).status).toBe(200)
    await oldRun(8)
    await p.services.retention.runDue(T)
    const got = await call('GET', 'agency-owner')
    expect(got.body).toMatchObject({ enabled: true, fullDays: 7, keptDays: 14, updatedBy: 'olive' })
    expect(got.body.purges).toEqual([expect.objectContaining({ runs: 1, files: 0, trigger: 'schedule', actor: 'system' })])
  })
})

describe('a purge in batches, with everything of a run', () => {
  const add = (n: number) =>
    p.root.query(`insert into runs (id, tenant_id, workflow, status, trigger_kind, input, finished_at) select 'r' || lpad(x::text, 4, '0'), $1, 'w', 'finished', 'api', '{}'::jsonb, now() - interval '400 days' + x * interval '1 second' from generate_series(1, ${n}) x`, [T])
  const count = async (sql: string) => (await p.root.query<{ n: number }>(`select count(*)::int as n from ${sql}`))[0].n

  it('takes 200 runs a time, with an audit entry for each', async () => {
    await setup()
    await add(450)
    expect(await p.services.retention.purge(T)).toEqual({ runs: 450 })
    expect((await audit('retention.purge')).map((a) => (a.detail as { runs: number }).runs).sort((a, b) => a - b)).toEqual([50, 200, 200])
  })

  it('removes the read text of documents and what a tool sent back', async () => {
    await setup()
    const id = await oldRun(400)
    const q = (sql: string, params: unknown[] = []) => p.root.query(sql, [T, ...params])
    await p.documents.put(`${T}/api/a.txt`, new TextEncoder().encode('secret'))
    await q(`insert into documents (tenant_id, key, run_id) values ($1,$2,$3)`, [`${T}/api/a.txt`, id])
    await q(`insert into document_reads (tenant_id, id, key, sha256, reader, page_count) values ($1,'d1',$2,'h','text',1)`, [`${T}/api/a.txt`])
    await q(`insert into document_pages (tenant_id, document_id, page, text) values ($1,'d1',1,'secret')`)
    await q(`insert into document_fields (tenant_id, document_id, field, value, match) values ($1,'d1','total','secret','line')`)
    await q(`insert into events (tenant_id, run_id, seq, type, ts, data) values ($1,$2,999,'runner.event',now(),'{"output":"secret"}'::jsonb)`, [id])
    await p.services.retention.purge(T)
    expect([await count('document_reads'), await count('document_pages'), await count('document_fields')]).toEqual([0, 0, 0])
    expect(await count(`events where data::text like '%secret%'`)).toBe(0)
  })

  it('a file that cannot be removed holds back its own batch only, and the purge says so', async () => {
    await setup()
    await add(250)
    await p.root.query(`insert into documents (tenant_id, key, run_id) values ($1,'stuck','r0001')`, [T])
    const remove = p.documents.delete!.bind(p.documents)
    p.documents.delete = async (key: string) => (key === 'stuck' ? Promise.reject(new Error('disk says no')) : remove(key))
    await expect(p.services.retention.purge(T)).rejects.toThrow('disk says no')
    expect(await count(`runs where meta->>'purged' = 'true'`)).toBe(50)
    p.documents.delete = remove
    expect(await p.services.retention.purge(T)).toEqual({ runs: 200 })
  })
})
