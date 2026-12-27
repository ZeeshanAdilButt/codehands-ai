import { describe, it, expect, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createPgliteDatabase, dumpLogical, restoreLogical } from '@ap/adapters'
import { migrateAll, startTimers, startWorkerHeartbeat, type Platform } from '@ap/control-api'
import { HeartbeatService } from '@ap/services'
import { manual, miniPlatform } from './helpers.ts'

const fast = { alertMs: 20, noticeMs: 20, scheduleMs: 20, mailMs: 20, retentionMs: 20, recoveryMs: 20, housekeepingMs: 20 }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const names = async (p: Platform) => (await p.root.query<{ name: string }>('select distinct name from heartbeats order by name')).map((r) => r.name)
/** A busy computer needs longer for the first pass, so this waits for the beat and not for a fixed time. */
const soon = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 15_000, interval: 50 })

let p: Platform | undefined
afterEach(async () => {
  await p?.close()
  p = undefined
})

describe('heartbeats', () => {
  it('every timer beats when a pass completes, and removes its rows when it stops', async () => {
    p = await miniPlatform([manual])
    const timers = startTimers(p, fast)
    await soon(async () => expect(await names(p!)).toEqual(['timer:alerts', 'timer:housekeeping', 'timer:mail', 'timer:notices', 'timer:recovery', 'timer:retention', 'timer:schedules']))
    await timers.stop()
    expect(await names(p)).toEqual([])
  })

  it('a pass that never ends writes no beat', async () => {
    p = await miniPlatform([manual])
    p.quality.alerts.evaluate = () => new Promise(() => {})
    const timers = startTimers(p, fast)
    await soon(async () => expect(await names(p!)).toContain('timer:notices'))
    await sleep(500)
    expect(await names(p)).not.toContain('timer:alerts')
    void timers.stop() // waits for the pass that never ends, so it is not awaited
  })

  it('a worker beats while it is healthy and not otherwise', async () => {
    p = await miniPlatform([manual])
    let healthy = false
    const beat = startWorkerHeartbeat(p, 'host:1', () => healthy, 20)
    await sleep(100)
    expect(await names(p)).toEqual([])
    healthy = true
    await soon(async () => expect(await names(p!)).toEqual(['worker']))
    await beat.stop()
    expect(await names(p)).toEqual([])
  })

  it('old rows are pruned and ages are told in seconds', async () => {
    p = await miniPlatform([manual])
    const h = new HeartbeatService(p.root)
    await h.beat('worker', 'a', { pool: 1 })
    await h.beat('worker', 'gone')
    await p.root.query(`update heartbeats set at = now() - interval '8 days' where instance = 'gone'`)
    await h.prune()
    const rows = await h.ages()
    expect(rows.map((r) => r.instance)).toEqual(['a'])
    expect(rows[0].age).toBeLessThan(60)
    expect(rows[0].detail).toEqual({ pool: 1 })
  })

  it('are not part of a logical backup, and do not make a restore target count as used', async () => {
    p = await miniPlatform([manual])
    await new HeartbeatService(p.root).beat('worker', 'a')
    const dump = await dumpLogical(p.root)
    expect(dump.tables.heartbeats).toBeUndefined()
    expect(dump.tables.operator_alerts).toBeUndefined()
    const root = await createPgliteDatabase()
    await migrateAll(root)
    await new HeartbeatService(root).beat('worker', 'b')
    await expect(restoreLogical(root, dump)).resolves.toBeTruthy()
    await root.close()
  })

  it('the backup loop records its beat', () => {
    expect(readFileSync(new URL('../deploy/backup-loop.sh', import.meta.url), 'utf8')).toContain('insert into heartbeats')
  })
})
