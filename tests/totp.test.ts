import { describe, it, expect } from 'vitest'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPgliteDatabase, createSealer, dumpLogical, migrate } from '@ap/adapters'
import { base32Decode, base32Encode, matchStep, newRecoveryCodes, normaliseRecovery, totp } from '@ap/services'

/** The SHA-1 test secret of RFC 6238, appendix B. */
const SECRET = Buffer.from('12345678901234567890', 'ascii')

describe('totp', () => {
  it('matches the RFC 6238 SHA-1 vectors', () => {
    const vectors: [number, string][] = [
      [59, '94287082'],
      [1111111109, '07081804'],
      [1111111111, '14050471'],
      [1234567890, '89005924'],
      [2000000000, '69279037'],
      [20000000000, '65353130'],
    ]
    for (const [t, want] of vectors) expect(totp(SECRET, Math.floor(t / 30), 8), String(t)).toBe(want)
  })

  it('writes and reads base32', () => {
    expect(base32Encode(SECRET)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
    expect(base32Decode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq').equals(SECRET)).toBe(true)
    expect(() => base32Decode('not base32 !')).toThrow()
  })

  it('accepts the step before, the current one and the next, and nothing further', () => {
    const now = 1111111111_000
    const step = Math.floor(now / 30_000)
    for (const d of [-1, 0, 1]) expect(matchStep(SECRET, totp(SECRET, step + d), now)).toBe(step + d)
    for (const d of [-2, 2]) expect(matchStep(SECRET, totp(SECRET, step + d), now)).toBeUndefined()
    expect(matchStep(SECRET, '12345', now)).toBeUndefined()
    expect(matchStep(SECRET, 'abcdef', now)).toBeUndefined()
  })

  it('makes ten different recovery codes and reads them however they are typed', () => {
    const codes = newRecoveryCodes()
    expect(new Set(codes).size).toBe(10)
    for (const c of codes) expect(c).toMatch(/^[a-z2-7]{4}(-[a-z2-7]{4}){3}$/)
    expect(normaliseRecovery(' ABCD-efgh ijkl-MNOP ')).toBe('abcdefghijklmnop')
  })
})

describe('sealer', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'ap-seal-'))

  it('opens what it sealed, with the same key and for the same owner only', () => {
    const s = createSealer({ passphrase: 'a long enough passphrase here' })
    const sealed = s.seal('the secret', 'totp:usr_1')
    expect(sealed).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/)
    expect(sealed).not.toContain('the secret')
    expect(s.open(sealed, 'totp:usr_1')).toBe('the secret')
    expect(() => s.open(sealed, 'totp:usr_2')).toThrow()
    expect(() => createSealer({ passphrase: 'a different passphrase here!' }).open(sealed, 'totp:usr_1')).toThrow()
  })

  it('makes a key file only when sealing, and never takes a left-over CHANGE as a key', () => {
    const d = dir()
    try {
      const keyFile = join(d, 'account.key')
      const s = createSealer({ passphrase: 'CHANGE', keyFile })
      expect(s.available()).toBe(true)
      expect(() => s.open('v1.aaaa.bbbb.cccc', 'totp:x')).toThrow()
      expect(existsSync(keyFile)).toBe(false)
      const sealed = s.seal('x', 'totp:x')
      expect(statSync(keyFile).size).toBeGreaterThan(40)
      expect(createSealer({ keyFile }).open(sealed, 'totp:x')).toBe('x')
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
    const none = createSealer({})
    expect(none.available()).toBe(false)
    expect(() => none.seal('x', 'y')).toThrow()
    expect(createSealer({ passphrase: 'CHANGE' }).available()).toBe(false)
  })
})

describe('two-step tables', () => {
  it('are made by the migration, and an open sign-in step is left out of a backup', async () => {
    const root = await createPgliteDatabase()
    try {
      await migrate(root)
      const names = Object.keys((await dumpLogical(root)).tables)
      expect(names).toEqual(expect.arrayContaining(['user_two_factor', 'two_factor_recovery_codes', 'account_settings']))
      expect(names).not.toContain('sign_in_challenges')
    } finally {
      await root.close()
    }
  })
})
