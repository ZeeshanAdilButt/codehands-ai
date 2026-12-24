import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MemoryMailer } from '@ap/adapters'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import { base32Decode, totp } from '@ap/services'
import { GET, POST } from '../web/src/api'
import { confirmEnrol, errorCode, linkStep, restartWords, secondStepOf, startEnrol, verifyStep } from '../web/src/two-factor'

// The sign-in screens' own steps against the real server: the two were built apart, and every screen test stands in for it.
const PW = 'correct horse battery'
let p: Platform

beforeAll(async () => {
  p = await createPlatform({ accountCost: { N: 16, r: 8, p: 1 }, mailer: new MemoryMailer(), env: { AP_ACCOUNT_KEY: 'a long enough passphrase for tests' } })
  // only an owner who has it on may require it of others
  const owner = await p.accounts.createUser({ email: 'first@test.local', password: PW, role: 'agency-owner' })
  const { secret } = await p.accounts.twoFactor.start(owner, PW)
  await p.accounts.twoFactor.confirm(owner, totp(base32Decode(secret), Math.floor(Date.now() / 30_000)))
  await p.accounts.createUser({ email: 'owner@test.local', password: PW, role: 'agency-owner' })
  await p.accounts.setTwoFactorRule('everyone', 'test', owner)
  const app = createApp(p, { apiKey: 'k' })
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => app.request(path, init))
})
afterAll(async () => {
  vi.unstubAllGlobals()
  await p.close()
})

describe('two-step sign-in, screens and server together', () => {
  const code = (secret: string, ahead = 0) => totp(base32Decode(secret), Math.floor(Date.now() / 30_000) + ahead)
  const signIn = async () => secondStepOf(await POST('/v1/auth/login', { email: 'owner@test.local', password: PW }))!

  it('sets it up at the first sign-in, then asks for a code', async () => {
    const first = await signIn()
    expect(first.mode).toBe('setup')
    const { secret, otpauthUri } = await startEnrol(POST, first)
    expect(otpauthUri).toContain(secret)
    expect((await confirmEnrol(POST, first, code(secret))).recoveryCodes.length).toBeGreaterThan(0)

    const again = await signIn()
    expect(again.mode).toBe('verify')
    // the next code: each one works once
    await expect(verifyStep(POST, again, code(secret, 1))).resolves.toBeDefined()
    // no sign-in is waiting in a cookie here, which the page a GitHub or Google sign-in lands on says in these words
    const gone = await linkStep(GET).catch((e) => e)
    expect(restartWords(errorCode(gone))).toContain('Sign in again.')
  })
})
