import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, Licence, licenceSeller, OFFLINE_DAYS, type LicenceSeller } from '../src/index.ts'

const ORG = '11111111-2222-4333-8444-555555555555'
const KEY = 'CODEHANDS-AAAA-BBBB-CCCC-SECRET'
const SANDBOX: LicenceSeller = { server: 'sandbox', organization: ORG }
const DAY = 24 * 3600_000

/** A stand-in for Polar: one key, its limit and the computers on it. Answers as in the API reference of 2026-10. */
class FakePolar {
  limit: number | null = 2
  good = true
  expires: string | null = null
  computers = new Map<string, string>()
  calls: { url: string; body: any; headers: Headers }[] = []
  /** Takes the place of the next answers. */
  instead?: () => Response | Promise<Response>
  private n = 0
  get paths() {
    return this.calls.map((c) => c.url.split('/').pop())
  }
  fetch = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    this.calls.push({ url, body, headers: new Headers(init.headers) })
    if (this.instead) return this.instead()
    const no = (status: number, error: string) => Response.json({ error, detail: 'said by Polar' }, { status })
    const key = { display_key: '****-SECRET', expires_at: this.expires, limit_activations: this.limit, status: 'granted' }
    if (body.key !== KEY || body.organization_id !== ORG) return no(404, 'ResourceNotFound')
    if (url.endsWith('/activate')) {
      if (!this.good || this.limit === null || this.computers.size >= this.limit) return no(403, 'NotPermitted')
      const id = `act-${++this.n}`
      this.computers.set(id, body.label)
      return Response.json({ id, license_key: key })
    }
    const known = this.computers.has(body.activation_id)
    if (url.endsWith('/deactivate')) return this.computers.delete(body.activation_id) ? new Response(null, { status: 204 }) : no(404, 'ResourceNotFound')
    return this.good && (this.limit === null || known) ? Response.json(key) : no(404, 'ResourceNotFound')
  }) as unknown as typeof fetch
}

let dataDir: string
let polar: FakePolar
let now: number
const offline = () => Promise.reject(new TypeError('fetch failed'))
const open = (seller = SANDBOX) => new Licence({ dataDir, seller, computer: 'DESK-1', fetch: polar.fetch, now: () => now })

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'jiffy-licence-'))
  polar = new FakePolar()
  now = Date.parse('2027-01-01T10:00:00Z')
})
afterEach(() => rmSync(dataDir, { recursive: true, force: true }))

describe('who sells the licence', () => {
  it('is nobody unless it is set, and the sandbox unless told otherwise', () => {
    expect(licenceSeller({})).toBeUndefined()
    expect(licenceSeller({ JIFFY_POLAR_ORGANIZATION: ` ${ORG} ` })).toEqual(SANDBOX)
    expect(licenceSeller({ JIFFY_POLAR_ORGANIZATION: ORG, JIFFY_POLAR_SERVER: 'production' })?.server).toBe('production')
  })
  it('refuses a setting that cannot be right', () => {
    expect(() => licenceSeller({ JIFFY_POLAR_ORGANIZATION: 'my-shop' })).toThrow(/organization id/)
    expect(() => licenceSeller({ JIFFY_POLAR_ORGANIZATION: ORG, JIFFY_POLAR_SERVER: 'live' })).toThrow(/sandbox or production/)
  })
})

describe('activating', () => {
  it('activates this computer, asks the sandbox without a token, and remembers it after a restart', async () => {
    expect((await open().view()).state).toBe('none')
    const v = await open().activate(KEY)
    expect(v).toMatchObject({ state: 'active', sandbox: true, licence: { displayKey: '****-SECRET', computer: 'DESK-1' } })
    expect(polar.calls[0].url).toBe('https://sandbox-api.polar.sh/v1/customer-portal/license-keys/activate')
    expect(polar.calls[0].body).toEqual({ key: KEY, label: 'DESK-1', organization_id: ORG })
    expect(polar.calls[0].headers.has('authorization')).toBe(false)
    expect((await open().view()).state).toBe('active')
  })
  it('uses the real shop only when told to, and does not take a sandbox licence for a real one', async () => {
    await open().activate(KEY)
    const real = open({ server: 'production', organization: ORG })
    expect((await real.view()).state).toBe('none')
    await real.activate(KEY)
    expect(polar.calls.at(-1)!.url).toMatch(/^https:\/\/api\.polar\.sh\//)
  })
  it('keeps the whole key out of the answers and out of the file', async () => {
    const v = await open().activate(KEY)
    expect(JSON.stringify(v)).not.toContain(KEY)
    expect(readFileSync(open().file, 'utf8')).not.toContain(KEY)
  })
  it('takes a key of a product that does not count computers', async () => {
    polar.limit = null
    expect((await open().activate(KEY)).state).toBe('active')
    expect(polar.paths).toEqual(['activate', 'validate'])
    await open().check()
    expect(polar.calls.at(-1)!.body).toEqual({ key: KEY, organization_id: ORG })
    await open().remove()
    expect(polar.paths).not.toContain('deactivate')
  })
  it('says why a key is refused and keeps nothing', async () => {
    await expect(open().activate('WRONG')).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/does not know this key/) })
    polar.limit = 0
    await expect(open().activate(KEY)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/as many computers.*said by Polar/) })
    polar.instead = () => Response.json({ detail: [] }, { status: 422 })
    await expect(open().activate(KEY)).rejects.toMatchObject({ status: 400 })
    polar.instead = () => Response.json({ surprise: true })
    await expect(open().activate(KEY)).rejects.toMatchObject({ status: 502 })
    polar.instead = offline
    await expect(open().activate(KEY)).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/could not be reached/) })
    expect(existsSync(open().file)).toBe(false)
  })
  it('does not use up a second place when there is a licence already, also for two clicks at once', async () => {
    const l = open()
    const both = await Promise.allSettled([l.activate(KEY), l.activate(KEY)])
    expect(both.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
    expect(polar.computers.size).toBe(1)
  })
  it('gives the place back when the licence cannot be saved', async () => {
    const l = open()
    ;(l as any).vault.set = () => Promise.reject(new Error('disk full'))
    await expect(l.activate(KEY)).rejects.toThrow('disk full')
    expect(polar.computers.size).toBe(0)
  })
})

describe('checking', () => {
  it(`stays active for ${OFFLINE_DAYS} days without internet, then asks for a check, and comes back`, async () => {
    const l = open()
    await l.activate(KEY)
    polar.instead = offline
    now += (OFFLINE_DAYS - 1) * DAY
    await l.checkWhenDue()
    expect((await l.view()).state).toBe('active')
    now += 2 * DAY
    expect((await l.view()).state).toBe('unchecked')
    await expect(l.check()).rejects.toMatchObject({ status: 502 })
    polar.instead = undefined
    await l.checkWhenDue()
    expect((await l.view()).state).toBe('active')
  })
  it('asks once a day and not more', async () => {
    const l = open()
    await l.activate(KEY)
    now += DAY / 2
    await l.checkWhenDue()
    expect(polar.paths).toEqual(['activate'])
    now += DAY
    await l.checkWhenDue()
    await l.checkWhenDue()
    expect(polar.paths).toEqual(['activate', 'validate'])
  })
  it('stops when Polar says no, and is active again when Polar takes it back', async () => {
    const l = open()
    await l.activate(KEY)
    polar.good = false
    expect((await l.check()).state).toBe('refused')
    polar.good = true
    expect((await l.check()).state).toBe('active')
  })
  it('does not take the words of a proxy, or a fault at Polar, for a no', async () => {
    const l = open()
    await l.activate(KEY)
    for (const answer of [() => new Response('<html>Sign in to the wifi', { status: 404 }), () => new Response('blocked', { status: 403 }), () => Response.json({}, { status: 500 }), () => Response.json({}, { status: 429 })]) {
      polar.instead = answer
      await expect(l.check()).rejects.toMatchObject({ status: 502 })
      expect((await l.view()).state).toBe('active')
    }
  })
  it('does not stay active past the day it runs out, or on a clock that was set back', async () => {
    polar.expires = '2027-01-04T10:00:00Z'
    const l = open()
    await l.activate(KEY)
    polar.instead = offline
    now += 2 * DAY
    expect((await l.view()).state).toBe('active')
    now += 2 * DAY
    expect((await l.view()).state).toBe('unchecked')
    now -= 10 * DAY
    expect((await l.view()).state).toBe('unchecked')
  })
})

describe('removing', () => {
  it('gives the place back and forgets the key', async () => {
    const l = open()
    await l.activate(KEY)
    expect((await l.remove()).state).toBe('none')
    expect(polar.computers.size).toBe(0)
    expect(existsSync(l.file)).toBe(false)
  })
  it('keeps the licence when Polar cannot be reached, so the place is not lost', async () => {
    const l = open()
    await l.activate(KEY)
    polar.instead = offline
    await expect(l.remove()).rejects.toMatchObject({ status: 502 })
    expect((await l.view()).state).toBe('active')
  })
  it('works when Polar no longer knows this computer', async () => {
    const l = open()
    await l.activate(KEY)
    polar.computers.clear()
    expect((await l.remove()).state).toBe('none')
  })
  it('is not undone by a check that was under way', async () => {
    const l = open()
    await l.activate(KEY)
    await Promise.all([l.check(), l.remove()])
    expect((await l.view()).state).toBe('none')
  })
  it('clears a file that cannot be opened, which the view explains', async () => {
    const l = open()
    await l.activate(KEY)
    writeFileSync(l.file, 'broken')
    expect((await l.view()).error).toMatch(/could not be opened/)
    expect(await l.remove()).not.toHaveProperty('error')
  })
})

describe('the routes', () => {
  const PASS = 'a long test passphrase'
  const start = async (licence?: Parameters<typeof createConsoleContext>[0]) => {
    const c = await createConsoleContext({ repoRoot: dataDir, dataDir: join(dataDir, 'data'), clientsDir: join(dataDir, 'clients'), memory: true, env: { PATH: process.env.PATH }, ...licence })
    const app = createConsoleApp(c)
    await ensureFirstOwner(c, { email: 'owner@test.local', password: PASS })
    await c.p.accounts.createUser({ email: 'builder@test.local', password: PASS, role: 'agency-builder' })
    const call = async (method: string, path: string, body?: unknown, who = 'owner') => {
      const { token } = await c.p.accounts.login(`${who}@test.local`, PASS)
      const r = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': 'demo-shop', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) })
      return { status: r.status, body: await r.json() }
    }
    return { c, call }
  }

  it('let the owner activate, check and remove, and nobody else', async () => {
    const { c, call } = await start({ licence: { seller: SANDBOX, computer: 'DESK-1', fetch: polar.fetch, now: () => now } })
    try {
      expect((await call('GET', '/api/licence', undefined, 'builder')).status).toBe(403)
      expect((await call('POST', '/api/licence', { key: KEY }, 'builder')).status).toBe(403)
      expect((await call('POST', '/api/licence', { key: '  ' })).status).toBe(400)
      expect((await call('POST', '/api/licence', { key: ` ${KEY} `, computer: 'Front desk' })).body.licence.computer).toBe('Front desk')
      expect((await call('POST', '/api/licence', { key: KEY })).status).toBe(409)
      expect((await call('POST', '/api/licence/check')).body.state).toBe('active')
      expect((await call('DELETE', '/api/licence')).body.state).toBe('none')
      expect((await call('GET', '/api/about')).body.licence).toBe(true)
    } finally {
      await c.close()
    }
  })
  it('are closed when nobody sells a licence', async () => {
    const { c, call } = await start()
    try {
      expect((await call('GET', '/api/licence')).status).toBe(404)
      expect((await call('GET', '/api/about')).body.licence).toBe(false)
    } finally {
      await c.close()
    }
  })
})
