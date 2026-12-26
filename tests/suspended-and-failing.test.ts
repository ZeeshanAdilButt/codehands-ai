import { describe, it, expect } from 'vitest'
import { FixedClock } from '@ap/adapters'
import type { Mailbox } from '@ap/ports'
import { T } from './helpers.ts'
import { triagePlatform } from './quality-helpers.ts'

/** A suspended workspace does no automatic work, and one schedule that fails does not stop the others. */

async function scheduled() {
  const clock = new FixedClock(new Date('2026-11-15T08:00:00Z'))
  const p = await triagePlatform({ qualityClock: clock })
  return { p, clock, s: p.quality.schedules }
}
const hourly = (name: string) => ({ workflow: 'triage', name, intervalSeconds: 3600, input: { text: name } })

describe('a suspended workspace', () => {
  it('fires no schedule, reads no mail, and starts with no backlog when it is active again', async () => {
    const { p, clock, s } = await scheduled()
    try {
      const { id } = await s.create(T, { ...hourly('a'), missedPolicy: 'catch_up' })
      await p.services.ingress.defineSource(T, { name: 'box', kind: 'email', workflow: 'triage' })
      let read = 0
      const mailbox: Mailbox = { fetchNew: async () => { read++; return [] } }
      const status = (v: string) => p.root.query('update tenants set status = $2 where id = $1', [T, v])

      await status('suspended')
      clock.t = new Date('2026-11-15T13:00:30Z')
      expect(await s.tick()).toEqual({ fired: 0, skipped: 0, deduped: 0 })
      expect(await p.services.ingress.pollEnabledEmails(async () => mailbox)).toEqual({ polled: 0, started: 0, failed: 0 })
      expect(read).toBe(0)
      expect((await p.services.admin.activeTenants()).map((t) => t.id)).not.toContain(T)

      await status('active')
      expect(await s.tick()).toEqual({ fired: 0, skipped: 0, deduped: 0 })
      expect((await s.get(T, id)).nextRunAt).toBe('2026-11-15T14:00:00.000Z')
      expect((await p.services.admin.activeTenants()).map((t) => t.id)).toContain(T)
    } finally {
      await p.close()
    }
  })
})

describe('a schedule that cannot fire', () => {
  it('is recorded on that schedule and does not stop the rest', async () => {
    const { p, clock, s } = await scheduled()
    try {
      const bad = await s.create(T, hourly('bad'))
      const broken = await s.create(T, hourly('broken'))
      const good = await s.create(T, hourly('good'))
      // one whose start is refused, and one whose stored row cannot be read
      const start = p.services.ingress.api.bind(p.services.ingress)
      p.services.ingress.api = async (...a: Parameters<typeof start>) => {
        if ((a[2] as { text?: string }).text === 'bad') throw new Error('no room left')
        return start(...a)
      }
      await p.root.forTenant(T).query(`update schedules set kind = 'cron', cron = 'nonsense' where id = $1`, [broken.id])
      clock.t = new Date('2026-11-15T09:00:30Z')
      const told: string[] = []
      expect(await s.tick({ onError: (e) => told.push((e as Error).message) })).toEqual({ fired: 1, skipped: 0, deduped: 0 })
      expect((await s.get(T, good.id)).fires[0]).toMatchObject({ status: 'fired' })
      const failed = await s.get(T, bad.id)
      expect(failed.fires[0]).toMatchObject({ status: 'failed', note: 'no room left' })
      // the time that could not be started stays due, so the next tick tries it again; the others moved on
      expect(failed.nextRunAt).toBe('2026-11-15T09:00:00.000Z')
      expect((await s.get(T, good.id)).nextRunAt).toBe('2026-11-15T10:00:00.000Z')
      expect((await s.get(T, broken.id)).fires[0]).toMatchObject({ status: 'failed' })
      expect(told).toHaveLength(2)
      // without a listener the failure still reaches the caller, after the others ran
      clock.t = new Date('2026-11-15T10:00:30Z')
      await expect(s.tick()).rejects.toThrow()
      expect((await s.get(T, good.id)).fires).toHaveLength(2)
    } finally {
      await p.close()
    }
  })
})

describe('a schedule', () => {
  it('is refused for a workflow that does not exist', async () => {
    const { p, s } = await scheduled()
    try {
      await expect(s.create(T, { workflow: 'no-such-flow', name: 'x', cron: '0 9 * * *' })).rejects.toMatchObject({ kind: 'not_found', message: expect.stringContaining('no-such-flow') })
    } finally {
      await p.close()
    }
  })
})
