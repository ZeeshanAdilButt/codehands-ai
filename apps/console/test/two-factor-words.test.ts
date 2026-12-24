import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { restartWords } from '../web/src/two-factor'

const source = (name: string) => readFileSync(new URL(`../web/src/${name}`, import.meta.url), 'utf8')

describe('what the two-step sign-in screens say', () => {
  it('tells the only owner who can reset a lost phone', () => {
    expect(source('Auth.tsx')).toContain('Are you the only owner?')
    expect(source('Auth.tsx')).toContain('pnpm ops two-factor-reset --email')
  })

  it('says that wrong codes can end a sign-in, not only slowness', () => {
    expect(restartWords('challenge_expired')).toBe('That took too long, or there were too many wrong codes. Sign in again. Check that the time on your phone is set automatically.')
    expect(restartWords('already_enabled')).toBe('Two-step sign-in is already on for this account. Sign in again.')
  })
})
