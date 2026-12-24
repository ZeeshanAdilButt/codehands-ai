import { afterEach, describe, expect, it, vi } from 'vitest'
import { GET, POST } from '../web/src/api'
import { eventWords } from '../web/src/account-events'
import { qrPath } from '../web/src/qr'
import { browserName, codesText, groupKey, landing, linkStep, needsNewSignIn, secondStepOf, startEnrol, confirmEnrol, verifyStep } from '../web/src/two-factor'

const URI = `otpauth://totp/Code%20Hands%20AI:owner%40example.test?secret=${'A'.repeat(32)}&issuer=Code%20Hands%20AI`

/** A stand-in for the sign-in routes: it keeps what was asked and answers as the server does. */
function standIn(answers: Record<string, [number, unknown]>) {
  const asked: { route: string; body: unknown }[] = []
  vi.stubGlobal('fetch', async (path: string, init: { method: string; body?: string }) => {
    const route = `${init.method} ${path}`
    asked.push({ route, body: init.body === undefined ? undefined : JSON.parse(init.body) })
    const [status, json] = answers[route] ?? [404, { error: 'not found' }]
    return new Response(JSON.stringify(json), { status })
  })
  return asked
}
afterEach(() => vi.unstubAllGlobals())

describe('the QR code', () => {
  it('is drawn as a square path, dark squares only, with a margin of 4, also for a long address', () => {
    for (const text of [URI, 'x'.repeat(200)]) {
      const { size, path } = qrPath(text)
      const at = [...path.matchAll(/M(\d+) (\d+)h1v1h-1z/g)].map((m) => [Number(m[1]), Number(m[2])])
      expect(at.length).toBeGreaterThan(100)
      expect(path).toBe(at.map(([x, y]) => `M${x} ${y}h1v1h-1z`).join(''))
      const xs = at.map((p) => p[0]), ys = at.map((p) => p[1])
      expect([Math.min(...xs), Math.min(...ys)]).toEqual([4, 4])
      expect([Math.max(...xs), Math.max(...ys)]).toEqual([size - 5, size - 5])
    }
  })
})

describe('signing in with a second step', () => {
  it('knows an answer that asks for one from a finished sign-in', () => {
    expect(secondStepOf({ token: 't', user: {} })).toBeUndefined()
    expect(secondStepOf({ twoFactor: { challenge: 'jfc_a', mode: 'verify', expiresAt: 'x' } })).toMatchObject({ challenge: 'jfc_a', mode: 'verify' })
  })

  it('verifies with the challenge it was given', async () => {
    const asked = standIn({ 'POST /v1/auth/login': [200, { twoFactor: { challenge: 'jfc_a', mode: 'verify', expiresAt: 'x' } }], 'POST /v1/auth/two-factor/verify': [200, { token: 't', redirect: '/' }] })
    const step = secondStepOf(await POST('/v1/auth/login', { email: 'a@b.test', password: 'p' }))!
    expect(await verifyStep(POST, step, ' 123456 ')).toMatchObject({ redirect: '/' })
    expect(asked[1]).toEqual({ route: 'POST /v1/auth/two-factor/verify', body: { challenge: 'jfc_a', code: '123456' } })
  })

  it('sets up during sign-in: start, confirm, and the recovery codes come back', async () => {
    const asked = standIn({
      'POST /v1/auth/two-factor/enroll/start': [200, { secret: 'ABCDEFGH', otpauthUri: URI }],
      'POST /v1/auth/two-factor/enroll/confirm': [200, { token: 't', redirect: '/#/runs', recoveryCodes: ['aaaa-bbbb-cccc-dddd'] }],
    })
    const step = { challenge: 'jfc_b', mode: 'setup' as const }
    expect((await startEnrol(POST, step)).secret).toBe('ABCDEFGH')
    expect((await confirmEnrol(POST, step, '654321')).recoveryCodes).toEqual(['aaaa-bbbb-cccc-dddd'])
    expect(asked.map((a) => a.body)).toEqual([{ challenge: 'jfc_b' }, { challenge: 'jfc_b', code: '654321' }])
  })

  it('after a GitHub or Google sign-in the challenge is in a cookie: nothing is sent for it', async () => {
    const asked = standIn({ 'GET /v1/auth/two-factor/challenge': [200, { mode: 'verify' }], 'POST /v1/auth/two-factor/verify': [200, { redirect: '/' }] })
    const step = await linkStep(GET)
    expect(step).toEqual({ mode: 'verify' })
    await verifyStep(POST, step, '111111')
    expect(asked[1].body).toEqual({ code: '111111' })
  })

  it('goes back to sign in for an expired challenge, and for set-up that is already done, not for a wrong code', async () => {
    standIn({
      'POST /v1/auth/two-factor/verify': [401, { error: 'that took too long', code: 'challenge_expired' }],
      'POST /v1/auth/two-factor/enroll/start': [409, { error: 'already on', code: 'already_enabled' }],
      'POST /v1/auth/two-factor/enroll/confirm': [401, { error: 'that code is not right', code: 'bad_code' }],
    })
    const step = { challenge: 'jfc_c', mode: 'verify' as const }
    expect(needsNewSignIn(await verifyStep(POST, step, '1').catch((e) => e))).toBe(true)
    expect(needsNewSignIn(await startEnrol(POST, step).catch((e) => e))).toBe(true)
    expect(needsNewSignIn(await confirmEnrol(POST, step, '1').catch((e) => e))).toBe(false)
  })

  it('only follows a redirect that stays on this site', () => {
    expect(landing('/#/runs')).toBe('/#/runs')
    for (const bad of ['/', '', undefined, null, 'https://x.test', '//x.test', '/\\x.test']) expect(landing(bad as string), String(bad)).toBeUndefined()
  })
})

describe('what a person reads', () => {
  it('says what happened in the sign-in log, also for an event it does not know', () => {
    expect(eventWords('two_factor.reset')).toBe('Reset two-step sign-in')
    expect(eventWords('something.new_here')).toBe('something new here')
  })
  it('shows the typed key in groups of four', () => expect(groupKey('ABCDEFGHIJ')).toBe('ABCD EFGH IJ'))
  it('saves the recovery codes one to a line, saying what they are', () => {
    expect(codesText(['a-b', 'c-d'])).toMatch(/recovery codes.*\n\na-b\nc-d\n$/s)
  })
  it('names a browser from what it calls itself', () => {
    expect(browserName('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36')).toBe('Chrome on Windows')
    expect(browserName('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0')).toBe('Edge on Windows')
    expect(browserName('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1')).toBe('Safari on iPhone')
    expect(browserName('Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0')).toBe('Firefox on Linux')
    expect(browserName('curl/8.0')).toBe('curl/8.0')
    expect(browserName(null)).toBe('Unknown browser')
  })
})
