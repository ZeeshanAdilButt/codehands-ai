import { describe, it, expect, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FixedClock, MemoryMailer, createPgliteDatabase, createSealer, dumpLogical, migrate, restoreLogical } from '@ap/adapters'
import { createApp } from '@ap/control-api'
import { AccountService, AuthError, OAuthService, SecondStepNeeded, base32Decode, totp, type FetchLike } from '@ap/services'
import type { DatabaseRoot } from '@ap/ports'
import { basicLib, miniPlatform } from './helpers.ts'

const COST = { N: 16, r: 8, p: 1 }
const repo = fileURLToPath(new URL('..', import.meta.url))
const PW = 'correct horse battery'
const KEY = 'a long enough passphrase for tests'
let root: DatabaseRoot | undefined
let clock: FixedClock
let acc: AccountService
let ownerId: string

afterEach(async () => {
  await root?.close()
  root = undefined
})

async function setup() {
  root = await createPgliteDatabase()
  await migrate(root)
  clock = new FixedClock(new Date('2026-11-15T10:00:00Z'))
  acc = new AccountService(root, { clock, mailer: new MemoryMailer(), cost: COST, consoleUrl: 'https://console.test', sealer: createSealer({ passphrase: KEY }) })
  ownerId = await acc.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
  return acc
}

const step = () => Math.floor(clock.now().getTime() / 30_000)
const codeFor = (secret: string, d = 0) => totp(base32Decode(secret), step() + d)
/** A code that is not any of the three that would be accepted now. */
const wrongFor = (secret: string) => ['000000', '111111', '222222', '333333'].find((c) => ![-1, 0, 1].some((d) => codeFor(secret, d) === c))!
/** Each code works once, so a test that signs in again waits for the next one. */
const nextStep = () => clock.advance(30_000)

async function enrol(userId: string) {
  const { secret } = await acc.twoFactor.start(userId, PW)
  const { recoveryCodes } = await acc.twoFactor.confirm(userId, codeFor(secret))
  nextStep()
  return { secret, recoveryCodes }
}

async function needed(p: Promise<unknown>): Promise<SecondStepNeeded> {
  try {
    await p
  } catch (e) {
    if (e instanceof SecondStepNeeded) return e
    throw e
  }
  throw new Error('a session was made without the second step')
}
const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    if (e instanceof AuthError) return `${e.status}:${e.code}`
    throw e
  }
  return 'ok'
}
const count = async (sql: string, params: unknown[] = []) => Number((await root!.query(sql, params))[0].n)
const sessionsOf = (id: string) => count('select count(*)::int as n from sessions where user_id = $1', [id])
const events = async (action: string) => (await acc.audit(500)).filter((e) => e.action === action)

describe('the second step', () => {
  it('gives no session for the password alone once a person is enrolled', async () => {
    await setup()
    const { secret, recoveryCodes } = await enrol(ownerId)
    expect(recoveryCodes).toHaveLength(10)
    const n = await needed(acc.login('o@a.test', PW, { ip: '10.0.0.1' }))
    expect(n.mode).toBe('verify')
    expect(n.challenge).toMatch(/^jfc_/)
    expect(await sessionsOf(ownerId)).toBe(0)
    expect(await events('login')).toHaveLength(0)

    const s = await acc.verifySecondStep(n.challenge, codeFor(secret), { ip: '10.0.0.1' })
    expect(s.principal.userId).toBe(ownerId)
    expect(s.redirect).toBe('/')
    expect(await acc.authenticate(s.token)).toBeTruthy()
    expect((await events('login'))[0].detail).toEqual({ method: 'password', secondStep: 'totp' })
    // the challenge is used up, and the code with it
    expect(await code(acc.verifySecondStep(n.challenge, codeFor(secret)))).toBe('401:challenge_expired')
    const again = await needed(acc.login('o@a.test', PW))
    expect(await code(acc.verifySecondStep(again.challenge, codeFor(secret)))).toBe('401:bad_code')
  })

  it('stores neither the secret, the recovery codes nor the challenge as they are', async () => {
    await setup()
    const { secret, recoveryCodes } = await enrol(ownerId)
    const n = await needed(acc.login('o@a.test', PW))
    const stored = JSON.stringify([await root!.query('select * from user_two_factor'), await root!.query('select * from two_factor_recovery_codes'), await root!.query('select * from sign_in_challenges'), await root!.query('select * from account_events')])
    for (const s of [secret, recoveryCodes[0], recoveryCodes[0].replace(/-/g, ''), n.challenge]) expect(stored).not.toContain(s)
  })

  it('gives one session when one code is sent twice at the same moment', async () => {
    await setup()
    const { secret } = await enrol(ownerId)
    const a = await needed(acc.login('o@a.test', PW))
    const b = await needed(acc.login('o@a.test', PW))
    const c = codeFor(secret)
    const got = await Promise.all([code(acc.verifySecondStep(a.challenge, c)), code(acc.verifySecondStep(b.challenge, c))])
    expect(got.sort()).toEqual(['401:bad_code', 'ok'])
    expect(await sessionsOf(ownerId)).toBe(1)
  })

  it('refuses an old code, a sixth try on one challenge, and an eleventh wrong code in an hour', async () => {
    await setup()
    const { secret } = await enrol(ownerId)
    const first = await needed(acc.login('o@a.test', PW))
    expect(await code(acc.verifySecondStep(first.challenge, codeFor(secret, -2)))).toBe('401:bad_code')
    for (let i = 0; i < 4; i++) expect(await code(acc.verifySecondStep(first.challenge, wrongFor(secret)))).toBe('401:bad_code')
    expect(await code(acc.verifySecondStep(first.challenge, codeFor(secret)))).toBe('401:challenge_expired')

    const second = await needed(acc.login('o@a.test', PW))
    for (let i = 0; i < 5; i++) expect(await code(acc.verifySecondStep(second.challenge, wrongFor(secret)))).toBe('401:bad_code')
    const third = await needed(acc.login('o@a.test', PW))
    expect(await code(acc.verifySecondStep(third.challenge, codeFor(secret)))).toBe('429:throttled')
    expect((await events('two_factor.failed'))[0].detail).toEqual({ mode: 'verify' })
    // the same count holds for the signed-in routes, and ends after an hour
    expect(await code(acc.twoFactor.regenerate(ownerId, codeFor(secret)))).toBe('429:throttled')
    clock.advance(61 * 60_000)
    const later = await needed(acc.login('o@a.test', PW))
    expect(await code(acc.verifySecondStep(later.challenge, codeFor(secret)))).toBe('ok')
  })

  it('lets a challenge end after ten minutes', async () => {
    await setup()
    const { secret } = await enrol(ownerId)
    const n = await needed(acc.login('o@a.test', PW))
    clock.advance(10 * 60_000 + 1)
    expect(await code(acc.verifySecondStep(n.challenge, codeFor(secret)))).toBe('401:challenge_expired')
  })

  it('takes a recovery code once, however it is typed', async () => {
    await setup()
    const { recoveryCodes } = await enrol(ownerId)
    const a = await needed(acc.login('o@a.test', PW))
    await acc.verifySecondStep(a.challenge, recoveryCodes[3].toUpperCase().replace(/-/g, ' '))
    const b = await needed(acc.login('o@a.test', PW))
    expect(await code(acc.verifySecondStep(b.challenge, recoveryCodes[3]))).toBe('401:bad_code')
    expect((await events('two_factor.recovery_used'))[0].detail).toEqual({ left: 9 })
    expect((await acc.twoFactor.status(ownerId)).recoveryLeft).toBe(9)
  })

  it('still takes a recovery code when the server key is not the one that sealed the secret', async () => {
    await setup()
    const { secret, recoveryCodes } = await enrol(ownerId)
    const moved = new AccountService(root!, { clock, cost: COST, sealer: createSealer({ passphrase: 'another long passphrase entirely' }) })
    const n = await needed(moved.login('o@a.test', PW))
    expect(await code(moved.verifySecondStep(n.challenge, codeFor(secret)))).toBe('409:secret_unreadable')
    expect(await code(moved.verifySecondStep(n.challenge, recoveryCodes[0]))).toBe('ok')
  })

  it('ends open challenges on a password change, a reset and disabling the account', async () => {
    await setup()
    const id = await acc.createUser({ email: 'b@a.test', password: PW, role: 'agency-builder' })
    const { secret, recoveryCodes } = await enrol(id)
    const open = () => needed(acc.login('b@a.test', PW))

    let n = await open()
    await acc.changePassword(id, PW, 'another long passphrase')
    expect(await code(acc.verifySecondStep(n.challenge, codeFor(secret)))).toBe('401:challenge_expired')

    n = await needed(acc.login('b@a.test', 'another long passphrase'))
    const { link } = await acc.resetLinkFor(id, 'cli')
    await acc.confirmReset(new URL(link).searchParams.get('token')!, PW)
    expect(await code(acc.verifySecondStep(n.challenge, codeFor(secret)))).toBe('401:challenge_expired')

    n = await open()
    await acc.setUserStatus(id, 'disabled', 'owner')
    expect(await code(acc.verifySecondStep(n.challenge, recoveryCodes[0]))).toBe('401:challenge_expired')
  })

  it('asks for the code after a provider sign-in, and keeps where the person was going', async () => {
    await setup()
    const { secret } = await enrol(ownerId)
    const answer: FetchLike = async (url) => {
      const ok = (j: unknown) => ({ ok: true, status: 200, json: async () => j })
      if (url === 'https://google.test/token') return ok({ access_token: 't' })
      return ok({ sub: 'g-1', email: 'o@a.test', email_verified: true, name: 'O' })
    }
    const oauth = new OAuthService(root!, acc, { publicUrl: 'https://api.test', clock, fetch: answer, providers: { google: { clientId: 'i', clientSecret: 's', endpoints: { authorize: 'https://google.test/authorize', token: 'https://google.test/token', user: 'https://google.test/userinfo' } } } })
    const { url } = await oauth.start('google', { redirect: '/workflows' })
    const n = await needed(oauth.callback('google', { code: 'c', state: new URL(url).searchParams.get('state')! }))
    expect(n.mode).toBe('verify')
    expect(await sessionsOf(ownerId)).toBe(0)
    expect((await acc.verifySecondStep(n.challenge, codeFor(secret))).redirect).toBe('/workflows')
  })

  it('asks for the code when an existing account accepts an invitation, and still records the acceptance', async () => {
    await setup()
    const { secret } = await enrol(ownerId)
    await acc.createWorkspace({ id: 'acme', name: 'Acme' }, 'o')
    const inv = await acc.invite({ email: 'o@a.test', role: 'client-admin', tenantId: 'acme', by: 'o@a.test' })
    const n = await needed(acc.acceptInvitation(new URL(inv.link).searchParams.get('token')!, { password: PW }))
    expect(await sessionsOf(ownerId)).toBe(0)
    expect(await events('invitation.accepted')).toHaveLength(1)
    const s = await acc.verifySecondStep(n.challenge, codeFor(secret))
    expect(s.principal.memberships.map((m) => m.role).sort()).toEqual(['agency-owner', 'client-admin'])
  })

  it('binds only the first phone when two set-up sign-ins are open for one person', async () => {
    await setup()
    await root!.query(`insert into account_settings (key, value) values ('two_factor_required', 'everyone')`)
    const first = await needed(acc.login('o@a.test', PW))
    const second = await needed(acc.login('o@a.test', PW))
    expect([first.mode, second.mode]).toEqual(['setup', 'setup'])
    expect(await code(acc.verifySecondStep(first.challenge, '000000'))).toBe('409:not_enabled')

    const { secret } = await acc.enrolDuringSignIn(first.challenge)
    const both = await Promise.all([code(acc.confirmDuringSignIn(first.challenge, codeFor(secret))), code(acc.confirmDuringSignIn(first.challenge, codeFor(secret)))])
    expect(both.filter((r) => r === 'ok')).toHaveLength(1)
    expect(await sessionsOf(ownerId)).toBe(1)
    // the other sign-in ended with the set-up, and an enrolled secret is never replaced
    expect(await code(acc.enrolDuringSignIn(second.challenge))).toBe('401:challenge_expired')
    expect(await code(acc.confirmDuringSignIn(second.challenge, codeFor(secret)))).toBe('401:challenge_expired')
    expect(await code(acc.twoFactor.enrolStart(ownerId))).toBe('409:already_enabled')
  })

  it('does not ask the desktop app, which has no sign-in screen', async () => {
    await setup()
    await enrol(ownerId)
    const s = await acc.startSessionFor(ownerId, 'desktop')
    expect(await acc.authenticate(s.token)).toBeTruthy()
  })
})

describe('turning it on and off', () => {
  it('needs the password to start, changes nothing before a code is proved, and ends the other sessions', async () => {
    await setup()
    const here = await acc.login('o@a.test', PW)
    const elsewhere = await acc.login('o@a.test', PW)
    expect(await code(acc.twoFactor.start(ownerId, 'not the password'))).toBe('401:bad_credentials')
    expect(await code(acc.twoFactor.start(ownerId, undefined))).toBe('401:bad_credentials')
    const { secret, otpauthUri } = await acc.twoFactor.start(ownerId, PW)
    expect(secret).toMatch(/^[A-Z2-7]{32}$/)
    expect(otpauthUri).toBe(`otpauth://totp/Code%20Hands%20AI:o%40a.test?secret=${secret}&issuer=Code%20Hands%20AI`)
    expect(await acc.twoFactor.status(ownerId)).toEqual({ available: true, enabled: false, required: false, recoveryLeft: 0 })
    expect(await code(acc.twoFactor.confirm(ownerId, wrongFor(secret)))).toBe('401:bad_code')
    await acc.twoFactor.confirm(ownerId, codeFor(secret), here.principal.sessionId)
    expect(await acc.authenticate(here.token)).toBeTruthy()
    expect(await acc.authenticate(elsewhere.token)).toBeUndefined()
    expect(await events('two_factor.enabled')).toHaveLength(1)
    expect(await code(acc.twoFactor.start(ownerId, PW))).toBe('409:already_enabled')
    expect(await code(acc.twoFactor.confirm(ownerId, codeFor(secret)))).toBe('409:already_enabled')
  })

  it('forgets a set-up after fifteen minutes', async () => {
    await setup()
    const { secret } = await acc.twoFactor.start(ownerId, PW)
    clock.advance(15 * 60_000 + 1)
    expect(await code(acc.twoFactor.confirm(ownerId, codeFor(secret)))).toBe('409:not_enabled')
  })

  it('makes new recovery codes and turns off, each for a code', async () => {
    await setup()
    expect(await code(acc.twoFactor.disable(ownerId, '000000'))).toBe('409:not_enabled')
    expect(await code(acc.twoFactor.regenerate(ownerId, '000000'))).toBe('409:not_enabled')
    const { secret, recoveryCodes } = await enrol(ownerId)
    expect(await code(acc.twoFactor.regenerate(ownerId, wrongFor(secret)))).toBe('401:bad_code')
    const fresh = await acc.twoFactor.regenerate(ownerId, codeFor(secret))
    expect(fresh.recoveryCodes).not.toContain(recoveryCodes[0])
    expect(await code(acc.twoFactor.disable(ownerId, recoveryCodes[0]))).toBe('401:bad_code')
    await acc.twoFactor.disable(ownerId, fresh.recoveryCodes[0])
    expect(await count('select count(*)::int as n from two_factor_recovery_codes')).toBe(0)
    expect((await acc.login('o@a.test', PW)).token).toMatch(/^jfs_/)
    expect(await events('two_factor.disabled')).toHaveLength(1)
    expect(await events('two_factor.recovery_regenerated')).toHaveLength(1)
  })

  it('cannot be set up on a server with no key', async () => {
    await setup()
    const bare = new AccountService(root!, { clock, cost: COST })
    expect(await code(bare.twoFactor.start(ownerId, PW))).toBe('409:two_factor_unavailable')
    expect((await bare.login('o@a.test', PW)).token).toMatch(/^jfs_/)
  })
})

describe('the rule for the installation', () => {
  it('turns on only for an enrolled owner, and signs out whoever it covers and is not enrolled', async () => {
    await setup()
    await acc.createWorkspace({ id: 'acme', name: 'Acme' }, 'o')
    const builder = await acc.createUser({ email: 'b@a.test', password: PW, role: 'agency-builder' })
    await acc.createUser({ email: 's@acme.test', password: PW, role: 'client-staff', tenantId: 'acme' })
    const builderSession = await acc.login('b@a.test', PW)
    const staffSession = await acc.login('s@acme.test', PW)

    expect(await code(acc.setTwoFactorRule('agency', 'o@a.test', ownerId))).toBe('409:enrol_first')
    expect(await code(new AccountService(root!, { clock }).setTwoFactorRule('agency', 'o@a.test', ownerId))).toBe('409:two_factor_unavailable')
    const { secret } = await enrol(ownerId)
    expect(await acc.twoFactorRule()).toEqual({ required: 'off', available: true })
    expect(await acc.setTwoFactorRule('agency', 'o@a.test', ownerId)).toEqual({ required: 'agency', available: true, sessionsEnded: 1 })
    expect(await acc.authenticate(builderSession.token)).toBeUndefined()
    expect(await acc.authenticate(staffSession.token)).toBeTruthy()
    expect((await events('two_factor.rule_changed'))[0].detail).toEqual({ from: 'off', to: 'agency', sessionsEnded: 1 })

    const n = await needed(acc.login('b@a.test', PW))
    expect(n.mode).toBe('setup')
    const bound = await acc.enrolDuringSignIn(n.challenge)
    const s = await acc.confirmDuringSignIn(n.challenge, codeFor(bound.secret))
    expect(s.recoveryCodes).toHaveLength(10)
    expect(await acc.authenticate(s.token)).toBeTruthy()
    nextStep()
    expect(await code(acc.twoFactor.disable(builder, codeFor(bound.secret)))).toBe('409:two_factor_required')
    expect(await code(acc.twoFactor.disable(ownerId, codeFor(secret)))).toBe('409:two_factor_required')
    expect((await acc.twoFactor.status(builder)).required).toBe(true)

    // after an owner reset, a covered person binds a phone again at the next sign-in
    await acc.resetTwoFactor(builder, 'o@a.test')
    expect((await needed(acc.login('b@a.test', PW))).mode).toBe('setup')

    await acc.setTwoFactorRule('everyone', 'o@a.test', ownerId)
    expect(await acc.authenticate(staffSession.token)).toBeUndefined()
    expect((await needed(acc.login('s@acme.test', PW))).mode).toBe('setup')

    await acc.setTwoFactorRule('off', 'cli')
    expect((await acc.login('s@acme.test', PW)).token).toMatch(/^jfs_/)
  })

  it('ends the old sessions of a client who is given an agency seat', async () => {
    await setup()
    await acc.createWorkspace({ id: 'acme', name: 'Acme' }, 'o')
    await acc.createUser({ email: 's@acme.test', password: PW, role: 'client-staff', tenantId: 'acme' })
    await enrol(ownerId)
    await acc.setTwoFactorRule('agency', 'o@a.test', ownerId)
    const old = await acc.login('s@acme.test', PW)
    const inv = await acc.invite({ email: 's@acme.test', role: 'agency-builder', by: 'o@a.test' })
    const n = await needed(acc.acceptInvitation(new URL(inv.link).searchParams.get('token')!, { password: PW }))
    expect(n.mode).toBe('setup')
    expect(await acc.authenticate(old.token)).toBeUndefined()
  })

  it('is read and changed by a signed-in owner over HTTP, never by the machine key', async () => {
    const p = await miniPlatform(basicLib, { accountCost: COST, mailer: new MemoryMailer(), env: { AP_ACCOUNT_KEY: KEY } })
    try {
      const app = createApp(p, { apiKey: 'svc-key' })
      const id = await p.accounts.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
      await p.accounts.createUser({ email: 'b@a.test', password: PW, role: 'agency-builder' })
      const owner = (await p.accounts.login('o@a.test', PW)).token
      const builder = (await p.accounts.login('b@a.test', PW)).token
      const call = async (token: string, method: string, body?: unknown) => {
        const r = await app.request('/v1/security/two-factor', { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-role': 'agency-owner' }, body: body ? JSON.stringify(body) : undefined })
        return { status: r.status, body: (await r.json()) as any }
      }
      expect(await call(owner, 'GET')).toEqual({ status: 200, body: { required: 'off', available: true } })
      expect((await call(builder, 'GET')).status).toBe(403)
      expect((await call('svc-key', 'PUT', { required: 'agency' })).status).toBe(400)
      expect((await call(owner, 'PUT', { required: 'sometimes' })).status).toBe(400)
      expect((await call(owner, 'PUT', { required: 'agency' })).body.code).toBe('enrol_first')
      const { secret } = await p.accounts.twoFactor.start(id, PW)
      await p.accounts.twoFactor.confirm(id, totp(base32Decode(secret), Math.floor(Date.now() / 30_000)))
      const fresh = await needed(p.accounts.login('o@a.test', PW))
      const s = await p.accounts.verifySecondStep(fresh.challenge, totp(base32Decode(secret), Math.floor(Date.now() / 30_000) + 1))
      expect(await call(s.token, 'PUT', { required: 'agency' })).toEqual({ status: 200, body: { required: 'agency', available: true, sessionsEnded: 1 } })
    } finally {
      await p.close()
    }
  })
})

describe('the way back in', () => {
  it('lets an owner reset another person, who then signs in with the password alone', async () => {
    const p = await miniPlatform(basicLib, { accountCost: COST, mailer: new MemoryMailer(), env: { AP_ACCOUNT_KEY: KEY } })
    try {
      const app = createApp(p, { apiKey: 'svc-key' })
      const a = p.accounts
      await a.createWorkspace({ id: 'acme', name: 'Acme' }, 'o')
      const owner = await a.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
      const staff = await a.createUser({ email: 's@acme.test', password: PW, role: 'client-staff', tenantId: 'acme' })
      await a.createUser({ email: 'c@acme.test', password: PW, role: 'client-admin', tenantId: 'acme' })
      const ownerToken = (await a.login('o@a.test', PW)).token
      const adminToken = (await a.login('c@acme.test', PW)).token
      const staffSession = await a.login('s@acme.test', PW)
      const { secret } = await a.twoFactor.start(staff, PW)
      await a.twoFactor.confirm(staff, totp(base32Decode(secret), Math.floor(Date.now() / 30_000)), staffSession.principal.sessionId)
      const open = await needed(a.login('s@acme.test', PW))

      const reset = (token: string, id: string) => app.request(`/v1/users/${id}/two-factor/reset`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-role': 'agency-owner' } })
      const listed = async () => ((await (await app.request('/v1/users', { headers: { authorization: `Bearer ${ownerToken}` } })).json()) as any[]).map((u) => [u.email, u.twoFactor])
      expect(await listed()).toEqual([['c@acme.test', false], ['o@a.test', false], ['s@acme.test', true]])
      expect((await reset(adminToken, staff)).status).toBe(403)
      expect((await reset('svc-key', staff)).status).toBe(400)
      expect((await reset(ownerToken, owner)).status).toBe(409)
      expect((await reset(ownerToken, 'usr_nobody')).status).toBe(404)
      expect((await reset(ownerToken, staff)).status).toBe(200)

      expect(await a.authenticate(staffSession.token)).toBeUndefined()
      expect(await code(a.verifySecondStep(open.challenge, '000000'))).toBe('401:challenge_expired')
      expect((await a.login('s@acme.test', PW)).token).toMatch(/^jfs_/)
      expect((await listed())[2]).toEqual(['s@acme.test', false])
      expect((await a.audit()).find((e) => e.action === 'two_factor.reset')).toMatchObject({ actor: 'o@a.test', target: staff })
    } finally {
      await p.close()
    }
  })

  // Test seeds via createPgliteDatabase (real Postgres in CI) while the spawned ops CLI opens a fresh embedded DB
  it.skipIf(!!process.env.AP_TEST_ON_POSTGRES)('lets the server operator reset a locked out owner without the account key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ap-2fa-ops-'))
    try {
      const open = async () => {
        const db = await createPgliteDatabase({ dataDir: join(dir, 'db') })
        await migrate(db)
        return db
      }
      let db = await open()
      let svc = new AccountService(db, { cost: COST, sealer: createSealer({ passphrase: KEY }) })
      const id = await svc.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
      const { secret } = await svc.twoFactor.start(id, PW)
      await svc.twoFactor.confirm(id, totp(base32Decode(secret), Math.floor(Date.now() / 30_000)))
      await db.close()

      const env: NodeJS.ProcessEnv = { ...process.env, AP_DATA_DIR: dir }
      delete env.DATABASE_URL
      delete env.AP_ACCOUNT_KEY
      delete env.ANTHROPIC_API_KEY
      const r = spawnSync(process.execPath, ['--import', 'tsx', 'apps/cli/src/ops.ts', 'two-factor-reset', '--email', 'o@a.test'], { cwd: repo, env, encoding: 'utf8', timeout: 120_000 })
      expect(r.stderr).toBe('')
      expect(r.status).toBe(0)

      db = await open()
      svc = new AccountService(db, { cost: COST })
      expect((await svc.login('o@a.test', PW)).token).toMatch(/^jfs_/)
      await db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 180_000)

  it('keeps enrolment through a backup and restore, and carries no half-done sign-in', async () => {
    await setup()
    const { secret, recoveryCodes } = await enrol(ownerId)
    await needed(acc.login('o@a.test', PW))
    const dump = JSON.parse(JSON.stringify(await dumpLogical(root!)))
    expect(dump.tables.sign_in_challenges).toBeUndefined()
    const other = await createPgliteDatabase()
    try {
      await migrate(other)
      await restoreLogical(other, dump)
      const there = new AccountService(other, { clock, cost: COST, sealer: createSealer({ passphrase: KEY }) })
      expect(await code(there.verifySecondStep((await needed(there.login('o@a.test', PW))).challenge, codeFor(secret)))).toBe('ok')
      expect(await code(there.verifySecondStep((await needed(there.login('o@a.test', PW))).challenge, recoveryCodes[0]))).toBe('ok')
    } finally {
      await other.close()
    }
  })
})

describe('over HTTP', () => {
  it('signs in with a challenge cookie or field, and never puts a session cookie before the code', async () => {
    const p = await miniPlatform(basicLib, { accountCost: COST, mailer: new MemoryMailer(), env: { AP_ACCOUNT_KEY: KEY } })
    try {
      const app = createApp(p)
      const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
        const res = await app.request(path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
        return { status: res.status, body: (await res.json()) as any, cookies: res.headers.getSetCookie() }
      }
      const now = () => Math.floor(Date.now() / 30_000)
      const setupAnswer = await call('POST', '/v1/auth/setup', { email: 'o@a.test', password: PW })
      const auth = { authorization: `Bearer ${setupAnswer.body.token}` }
      expect((await call('GET', '/v1/auth/two-factor', undefined, auth)).body).toEqual({ available: true, enabled: false, required: false, recoveryLeft: 0 })
      const started = await call('POST', '/v1/auth/two-factor/start', { password: PW }, auth)
      const secret = base32Decode(started.body.secret)
      // the step before now, so the next one is still unused for the sign-in below
      expect((await call('POST', '/v1/auth/two-factor/confirm', { code: totp(secret, now() - 1) }, auth)).body.recoveryCodes).toHaveLength(10)

      const login = await call('POST', '/v1/auth/login', { email: 'o@a.test', password: PW })
      expect(login.status).toBe(200)
      expect(Object.keys(login.body)).toEqual(['twoFactor'])
      expect(login.body.twoFactor).toMatchObject({ mode: 'verify', challenge: expect.stringMatching(/^jfc_/), expiresAt: expect.any(String) })
      expect(login.cookies.join()).not.toContain('jiffy_session')
      expect(login.cookies[0]).toMatch(/^jiffy_2fa=jfc_[^;]+; .*Path=\/v1\/auth.*HttpOnly.*SameSite=Lax/i)
      const cookie = { cookie: login.cookies[0].split(';')[0] }
      expect((await call('GET', '/v1/auth/two-factor/challenge', undefined, cookie)).body).toEqual({ mode: 'verify' })
      expect((await call('GET', '/v1/auth/two-factor/challenge')).body.code).toBe('challenge_expired')

      const done = await call('POST', '/v1/auth/two-factor/verify', { code: totp(secret, now()) }, cookie)
      expect(done.status).toBe(200)
      expect(done.body).toMatchObject({ redirect: '/', user: { email: 'o@a.test' }, token: expect.stringMatching(/^jfs_/) })
      expect(done.cookies.join()).toContain('jiffy_session=jfs_')
      expect(done.cookies.join()).toMatch(/jiffy_2fa=;.*Max-Age=0/i)

      // a machine key is not a person
      const keyed = createApp(p, { apiKey: 'svc-key' })
      const r = await keyed.request('/v1/auth/two-factor', { headers: { authorization: 'Bearer svc-key' } })
      expect(r.status).toBe(400)
    } finally {
      await p.close()
    }
  })
})
