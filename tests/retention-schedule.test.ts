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
