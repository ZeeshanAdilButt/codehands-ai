import { describe, it, expect } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPlatform } from '@ap/control-api'
import { FakeHttp, FileVault, MemoryVault, createPgliteDatabase } from '@ap/adapters'

/** A Slack address given on an alert rule is kept as a secret: the database holds only where to read it from. */

const T = 't1'
const URL1 = 'https://hooks.slack.com/services/T0/B0/secretpart1'
const URL2 = 'https://hooks.slack.com/services/T0/B0/secretpart2'

const world = async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alert-hooks-'))
  const vault = new FileVault({ file: join(dir, 'v.json') })
  const http = new FakeHttp()
    .on('POST', '/services/T0/B0/secretpart1', () => ({ status: 200, headers: {}, body: 'ok' }))
    .on('POST', '/services/T0/B0/secretpart2', () => ({ status: 200, headers: {}, body: 'ok' }))
  const database = await createPgliteDatabase({})
  const open = () => createPlatform({ database, vault, alertHttp: http })
  const p = await open()
  await p.services.admin.ensureTenant(T)
  const stored = async () => JSON.stringify(await p.root.query('select channels from alert_rules order by created_at'))
  const channelsOf = async (id: string) => (await p.root.query<{ channels: any[] }>('select channels from alert_rules where id = $1', [id]))[0]!.channels
  const send = (channels: any[]) => (p.quality.alerts as any).deliver(T, channels, { type: 'budget', workflow: null, text: 'hello' })
  return { p, vault, http, open, stored, channelsOf, send, dir }
}

describe('Slack addresses on alert rules', () => {
  it('are stored in the vault, never returned, and removed with the rule', async () => {
    const w = await world()
    const id = await w.p.quality.alerts.createRule(T, { type: 'budget', channels: [{ kind: 'slack', url: URL1 }] })
    expect(await w.stored()).not.toContain('secretpart')
    expect(readFileSync(join(w.dir, 'v.json'), 'utf8')).not.toContain('secretpart')
    expect(await w.p.quality.alerts.rules(T)).toMatchObject([{ channels: [{ kind: 'slack', url: 'https://hooks.slack.com/...' }] }])
    expect(JSON.stringify(await w.p.quality.alerts.rules(T))).not.toContain('secretpart')

    // sending back what the list showed keeps the address
    const masked = (await w.p.quality.alerts.rules(T))[0]!.channels
    await w.p.quality.alerts.updateRule(T, id, { channels: masked })
    expect(await w.send(await w.channelsOf(id))).toEqual([{ channel: 'slack', ok: true }])

    const ref = (await w.channelsOf(id))[0] as { ref: string }
    // not the shape of a connection's own secret (ws/<workspace>/<name>/<env>), so no connection can name it
    expect(ref.ref).toMatch(/^ws\/t1\/alert-slack-hook_[^/]+$/)
    await w.p.quality.alerts.updateRule(T, id, { channels: [{ kind: 'slack', url: URL2 }] })
    expect(await w.vault.get(ref.ref)).toBeUndefined()
    const next = (await w.channelsOf(id))[0] as { ref: string }
    await w.p.quality.alerts.removeRule(T, id)
    expect(await w.vault.get(next.ref)).toBeUndefined()
    await w.p.close()
    rmSync(w.dir, { recursive: true, force: true })
  }, 60_000)

  it('saved in plain text before are moved into the vault on start', async () => {
    const w = await world()
    await w.p.root.query(`insert into alert_rules (tenant_id, id, workflow, type, channels) values ($1, 'ar_old', '*', 'budget', $2::jsonb)`, [T, JSON.stringify([{ kind: 'console' }, { kind: 'slack', url: URL1 }])])
    const again = await w.open()
    expect(await w.stored()).not.toContain('secretpart')
    const [rule] = await again.quality.alerts.rules(T)
    expect(rule!.channels).toEqual([{ kind: 'console' }, { kind: 'slack', url: 'https://hooks.slack.com/...' }])
    const [, slack] = await w.channelsOf('ar_old') as [unknown, { ref: string }]
    expect(await w.vault.get(slack.ref)).toBe(URL1)
    await w.open()
    expect(await w.vault.get(slack.ref)).toBe(URL1)
    await w.p.close()
    rmSync(w.dir, { recursive: true, force: true })
  }, 60_000)

  it('are refused where the server cannot store secrets', async () => {
    const p = await createPlatform({ vault: new MemoryVault() })
    await p.services.admin.ensureTenant(T)
    await expect(p.quality.alerts.createRule(T, { type: 'budget', channels: [{ kind: 'slack', url: URL1 }] })).rejects.toThrow(/cannot store secrets/)
    await p.close()
  }, 60_000)
})
