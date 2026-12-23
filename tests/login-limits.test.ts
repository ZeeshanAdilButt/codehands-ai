import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { FixedClock, MemoryMailer, createPgliteDatabase, migrate } from '@ap/adapters'
import { AccountService, AuthError, RateLimiter } from '@ap/services'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import type { DatabaseRoot, Mailer } from '@ap/ports'

const COST = { N: 16, r: 8, p: 1 }
const PW = 'correct horse battery'
const WRONG = 'guess guess guess'
const MINUTES = 60_000

const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    if (e instanceof AuthError) return `${e.status}:${e.code}`
    throw e
  }
  return 'ok'
}
const count = (list: string[], v: string) => list.filter((x) => x === v).length

let root: DatabaseRoot
let clock: FixedClock
let acc: AccountService

async function setup(o: { mailer?: Mailer; resetAnswerMs?: number } = {}) {
  root = await createPgliteDatabase()
  await migrate(root)
  clock = new FixedClock(new Date('2026-11-15T10:00:00Z'))
  acc = new AccountService(root, { clock, mailer: o.mailer ?? new MemoryMailer(), cost: COST, consoleUrl: 'https://jiffy.test', resetAnswerMs: o.resetAnswerMs })
  await acc.createUser({ email: 'one@a.test', password: PW, role: 'agency-owner' })
  await acc.createUser({ email: 'two@a.test', password: PW, role: 'agency-owner' })
}

describe('sign-in limits', () => {
  beforeEach(() => setup())
  afterEach(() => root.close())

  it('counts a guess before checking it, so guesses sent at once cannot all pass', async () => {
    const out = await Promise.all(Array.from({ length: 30 }, () => code(acc.login('one@a.test', WRONG, { ip: '10.0.0.1' }))))
    expect(count(out, '401:bad_credentials')).toBe(8)
    expect(count(out, '429:throttled')).toBe(22)
  })

  it('locks one account for a while, leaves another alone, and recovers when the time has passed', async () => {
    for (let i = 0; i < 8; i++) await code(acc.login('one@a.test', WRONG, { ip: '203.0.113.1' }))
    expect(await code(acc.login('one@a.test', PW, { ip: '203.0.113.2' }))).toBe('429:throttled')
    expect(await code(acc.login('two@a.test', PW, { ip: '203.0.113.1' }))).toBe('ok')
    clock.advance(16 * MINUTES)
    expect(await code(acc.login('one@a.test', PW, { ip: '203.0.113.2' }))).toBe('ok')
  })

  it('locks an address that guesses across many accounts, not other addresses, and a good sign-in is not held against it', async () => {
    for (let i = 0; i < 70; i++) expect(await code(acc.login('two@a.test', PW, { ip: '198.51.100.7' }))).toBe('ok')
    const out: string[] = []
    for (let i = 0; i < 65; i++) out.push(await code(acc.login(`nobody${i}@a.test`, WRONG, { ip: '198.51.100.7' })))
    expect(count(out, '401:bad_credentials')).toBe(64)
    expect(out.at(-1)).toBe('429:throttled')
    expect(await code(acc.login('two@a.test', PW, { ip: '198.51.100.7' }))).toBe('429:throttled')
    expect(await code(acc.login('two@a.test', PW, { ip: '198.51.100.8' }))).toBe('ok')
    clock.advance(16 * MINUTES)
    expect(await code(acc.login('two@a.test', PW, { ip: '198.51.100.7' }))).toBe('ok')
  })

  it('treats an email with no account exactly like a real one', async () => {
    const tries = async (email: string) => {
      const out: string[] = []
      for (let i = 0; i < 10; i++) out.push(await code(acc.login(email, WRONG)))
      return out
    }
    expect(await tries('nobody@a.test')).toEqual(await tries('one@a.test'))
  })

  it('a password reset lifts the lock, so the new password works at once', async () => {
    for (let i = 0; i < 8; i++) await code(acc.login('one@a.test', WRONG))
    expect(await code(acc.login('one@a.test', PW))).toBe('429:throttled')
    const userId = (await acc.userByEmail('one@a.test'))!.id
    const { link } = await acc.resetLinkFor(userId, 'cli')
    await acc.confirmReset(new URL(link).searchParams.get('token')!, 'a brand new passphrase')
    expect(await code(acc.login('one@a.test', 'a brand new passphrase'))).toBe('ok')
  })

  it('limits guessing the current password of a signed-in session', async () => {
    const s = await acc.login('one@a.test', PW)
    const change = (current: string) => code(acc.changePassword(s.principal.userId, current, 'a brand new passphrase', s.principal.sessionId))
    for (let i = 0; i < 8; i++) expect(await change(WRONG)).toBe('401:bad_credentials')
    expect(await change(PW)).toBe('429:throttled')
  })

  it('limits guessing an existing password through an invitation link', async () => {
    await acc.createWorkspace({ id: 'w1', name: 'W1' }, 'test')
    const { link } = await acc.invite({ email: 'one@a.test', role: 'client-staff', tenantId: 'w1', by: 'two@a.test' })
    const token = new URL(link).searchParams.get('token')!
    for (let i = 0; i < 8; i++) expect(await code(acc.acceptInvitation(token, { password: WRONG }))).toBe('401:bad_credentials')
    expect(await code(acc.acceptInvitation(token, { password: PW }))).toBe('429:throttled')
    expect(await code(acc.login('one@a.test', PW))).toBe('429:throttled')
  })

  it('forgets old counters instead of keeping one per email ever tried', () => {
    const c = new FixedClock(new Date('2026-11-15T10:00:00Z'))
    const l = new RateLimiter(8, MINUTES, c)
    for (let i = 0; i < 1200; i++) l.hit(`a${i}`)
    c.advance(2 * MINUTES)
    for (let i = 0; i < 1200; i++) l.hit(`b${i}`)
    expect(l.size).toBeLessThanOrEqual(1300)
  })
})

describe('asking for a password reset', () => {
  afterEach(() => root.close())

  it('takes as long for an unknown email as for a real one whose mail server is slow', async () => {
    let sent = false
    const slow: Mailer = { configured: true, send: async () => { await new Promise((r) => setTimeout(r, 2000)); sent = true } }
    await setup({ mailer: slow, resetAnswerMs: 200 })
    const time = async (email: string) => {
      const from = Date.now()
      await acc.requestReset(email)
      return Date.now() - from
    }
    const known = await time('one@a.test')
    const unknown = await time('nobody@a.test')
    expect(sent).toBe(false)
    expect(known).toBeLessThan(1500)
    expect(unknown).toBeGreaterThanOrEqual(190)
    expect(known).toBeGreaterThanOrEqual(190)
    await new Promise((r) => setTimeout(r, 2500)) // let the mail finish before the database closes
    expect(sent).toBe(true)
  })
})

describe('the address a sign-in comes from', () => {
  let p: Platform
  beforeEach(async () => {
    p = await createPlatform({ accountCost: COST })
    await p.accounts.createUser({ email: 'one@a.test', password: PW, role: 'agency-owner' })
    await p.accounts.createUser({ email: 'two@a.test', password: PW, role: 'agency-owner' })
  })
  afterEach(() => p.close())

  const login = async (app: ReturnType<typeof createApp>, email: string, password: string, peer: string, forwarded?: string) => {
    const res = await app.request(
      '/v1/auth/login',
      { method: 'POST', headers: { 'content-type': 'application/json', ...(forwarded ? { 'x-forwarded-for': forwarded } : {}) }, body: JSON.stringify({ email, password }) },
      { incoming: { socket: { remoteAddress: peer } } },
    )
    return res.status
  }
  const guessMany = async (app: ReturnType<typeof createApp>, peer: string, forwarded?: (i: number) => string) => {
    for (let i = 0; i < 64; i++) await login(app, `nobody${i}@a.test`, WRONG, peer, forwarded?.(i))
  }

  it('is the connection itself, and a header a stranger writes does not change it', async () => {
    const app = createApp(p)
    await guessMany(app, '203.0.113.9', (i) => `192.0.2.${i}`)
    expect(await login(app, 'one@a.test', PW, '203.0.113.9', '192.0.2.200')).toBe(429)
    expect(await login(app, 'one@a.test', PW, '203.0.113.10')).toBe(200)
  })

  it('is the last forwarded address when the connection is a proxy next to the server', async () => {
    const app = createApp(p)
    // the client writes the first entry, the proxy appends the last one
    await guessMany(app, '172.18.0.5', (i) => `192.0.2.${i}, 198.51.100.4`)
    expect(await login(app, 'one@a.test', PW, '172.18.0.5', '198.51.100.4')).toBe(429)
    expect(await login(app, 'two@a.test', PW, '172.18.0.5', '198.51.100.5')).toBe(200)
  })
})
