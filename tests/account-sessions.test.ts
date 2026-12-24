import { describe, it, expect, afterEach } from 'vitest'
import { FixedClock, MemoryMailer, createPgliteDatabase, migrate } from '@ap/adapters'
import { createApp } from '@ap/control-api'
import { AccountService, AuthError } from '@ap/services'
import type { DatabaseRoot } from '@ap/ports'
import { basicLib, miniPlatform } from './helpers.ts'

const COST = { N: 16, r: 8, p: 1 }
const PW = 'correct horse battery'
let root: DatabaseRoot | undefined
let clock: FixedClock

async function setup() {
  root = await createPgliteDatabase()
  await migrate(root)
  clock = new FixedClock(new Date('2026-11-15T10:00:00Z'))
  const acc = new AccountService(root, { clock, mailer: new MemoryMailer(), cost: COST, consoleUrl: 'https://console.test' })
  const id = await acc.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
  return { acc, id }
}
afterEach(async () => {
  await root?.close()
  root = undefined
})

const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    if (e instanceof AuthError) return `${e.status}:${e.code}`
    throw e
  }
  return 'ok'
}
const events = async (acc: AccountService, action: string) => (await acc.audit()).filter((e) => e.action === action)

describe('account sessions', () => {
  it('a password change cancels an unused reset link and records the address', async () => {
    const { acc, id } = await setup()
    const { link } = await acc.resetLinkFor(id, 'cli')
    const token = new URL(link).searchParams.get('token')!
    await acc.changePassword(id, PW, 'another long passphrase', undefined, { ip: '10.0.0.7' })
    expect(await code(acc.confirmReset(token, 'a third long passphrase'))).toBe('400:bad_token')
    expect((await events(acc, 'password.changed'))[0].ip).toBe('10.0.0.7')
  })

  it('ends every other session and records it', async () => {
    const { acc, id } = await setup()
    const keep = await acc.login('o@a.test', PW)
    const other = await acc.login('o@a.test', PW)
    await acc.login('o@a.test', PW)
    expect(await acc.endOtherSessions(id, keep.principal.sessionId, { ip: '10.0.0.8' })).toBe(2)
    expect(await acc.authenticate(keep.token)).toBeTruthy()
    expect(await acc.authenticate(other.token)).toBeUndefined()
    const e = (await events(acc, 'sessions.ended_others'))[0]
    expect(e.detail).toEqual({ count: 2 })
    expect(e.ip).toBe('10.0.0.8')
  })

  it('does not list an expired session', async () => {
    const { acc, id } = await setup()
    await acc.login('o@a.test', PW)
    clock.advance(8 * 24 * 3600_000)
    await acc.login('o@a.test', PW)
    expect(await acc.sessions(id)).toHaveLength(1)
  })

  it('records a sign-out and a session ended by hand', async () => {
    const { acc, id } = await setup()
    const a = await acc.login('o@a.test', PW)
    const b = await acc.login('o@a.test', PW)
    await acc.revokeSession(id, b.principal.sessionId, { ip: '10.0.0.9' })
    await acc.logout(a.token, { ip: '10.0.0.9' })
    await acc.logout('jfs_not_a_session')
    expect(await events(acc, 'logout')).toMatchObject([{ actor: 'o@a.test', target: id, ip: '10.0.0.9' }])
    expect(await events(acc, 'session.revoked')).toMatchObject([{ actor: 'o@a.test', detail: { sessionId: b.principal.sessionId } }])
  })

  it('the API ends other sessions and keeps the list of events within bounds', async () => {
    const p = await miniPlatform(basicLib, { accountCost: COST, mailer: new MemoryMailer() })
    try {
      const app = createApp(p)
      await p.accounts.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
      const keep = await p.accounts.login('o@a.test', PW)
      await p.accounts.login('o@a.test', PW)
      const headers = { authorization: `Bearer ${keep.token}` }
      const ended = await app.request('/v1/auth/sessions/end-others', { method: 'POST', headers })
      expect(await ended.json()).toEqual({ ok: true, ended: 1 })
      for (const q of ['abc', '-5', '100000', '']) {
        const r = await app.request(`/v1/account-events?limit=${q}`, { headers })
        expect(r.status, q).toBe(200)
        expect(((await r.json()) as unknown[]).length, q).toBeGreaterThan(0)
      }
    } finally {
      await p.close()
    }
  })
})
