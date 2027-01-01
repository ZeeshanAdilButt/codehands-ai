import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GUEST_EMAIL, GUEST_WORKSPACE, visitorNetwork } from '@ap/services'
import { createApp, createPlatform, prepareGuest, refreshGuestSamples, type Platform } from '@ap/control-api'
import { GUEST_MAY } from '../apps/control-api/src/auth.ts'
import { ROUTES, isKeyGate } from '../apps/control-api/src/permissions.ts'

/** "Continue as guest": a look at sample data without an account, that cannot change anything or see anything else. */
const cost = { N: 16, r: 8, p: 1 }
const PASS = 'a long test passphrase'
const json = { 'content-type': 'application/json' }
const make = async (on: boolean) => {
  const p = await createPlatform({ accountCost: cost, env: on ? { AP_GUEST_LOGIN: '1', AP_SUPPORT_CONTACT: 'help@agency.example.test' } : {} })
  await prepareGuest(p)
  return { p, app: createApp(p, {}) }
}
type App = ReturnType<typeof createApp>
const visit = async (app: App, headers: Record<string, string> = {}) => {
  const r = await app.request('/v1/auth/guest', { method: 'POST', headers })
  const body = await r.json() as any
  const as = { authorization: `Bearer ${body.token}` }
  return { status: r.status, body, cookie: r.headers.get('set-cookie'), call: (method: string, path: string, b?: unknown, h: Record<string, string> = {}) => app.request(path, { method, headers: { ...json, ...as, 'x-tenant-id': GUEST_WORKSPACE, ...h }, body: b === undefined ? undefined : JSON.stringify(b) }) }
}
const status = async (app: App) => (await (await app.request('/v1/auth/status')).json()) as any

describe('without the setting', () => {
  it('has no guest visit and makes no sample workspace', async () => {
    const { p, app } = await make(false)
    await p.accounts.createUser({ email: 'owner@example.test', password: PASS, role: 'agency-owner' })
    expect((await status(app)).guest).toBe(false)
    expect((await visit(app)).status).toBe(403)
    expect(await p.accounts.workspace(GUEST_WORKSPACE)).toBeUndefined()
    await p.close()
  })
})

describe('a workspace of a person with the same name', () => {
  it('is left alone, and no guest gets in', async () => {
    const p = await createPlatform({ accountCost: cost, env: { AP_GUEST_LOGIN: '1' } })
    await p.accounts.createUser({ email: 'owner@example.test', password: PASS, role: 'agency-owner' })
    await p.accounts.createWorkspace({ id: GUEST_WORKSPACE, name: 'A real client' }, 'owner@example.test')
    await prepareGuest(p)
    expect((await visit(createApp(p, {}))).status).toBe(403)
    expect(await p.root.forTenant(GUEST_WORKSPACE).query('select 1 from runs')).toHaveLength(0)
    await p.close()
  })
})

describe('a first start that is cut off', () => {
  it('is finished by the next start', async () => {
    const p = await createPlatform({ accountCost: cost, env: { AP_GUEST_LOGIN: '1' } })
    await p.accounts.createUser({ email: 'owner@example.test', password: PASS, role: 'agency-owner' })
    const deploy = p.deployWorkflow
    p.deployWorkflow = () => Promise.reject(new Error('the power went'))
    await prepareGuest(p) // logs it and lets the server start
    p.deployWorkflow = deploy
    expect(await p.root.forTenant(GUEST_WORKSPACE).query('select 1 from runs')).toHaveLength(0)
    await prepareGuest(p)
    await p.worker.drain()
    const states = (await p.root.forTenant(GUEST_WORKSPACE).query('select status from runs')).map((r) => r.status)
    expect(states).toHaveLength(6)
    expect(states).not.toContain('failed')
    // and one that lost some of the sample mails
    await p.root.forTenant(GUEST_WORKSPACE).query(`delete from runs where status = 'finished'`)
    await prepareGuest(p)
    expect(await p.root.forTenant(GUEST_WORKSPACE).query('select 1 from runs')).toHaveLength(6)
    await p.close()
  })
})

describe('visitorNetwork', () => {
  it('counts one IPv6 network as one visitor and an IPv4 address as itself', () => {
    expect(visitorNetwork('203.0.113.9')).toBe('203.0.113.9')
    expect(visitorNetwork('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2')
    expect(visitorNetwork('2001:db8:1:2::9')).toBe('2001:db8:1:2')
    expect(visitorNetwork('2001:db8::1')).toBe('2001:db8:0:0')
    expect(visitorNetwork('::1')).toBe('0:0:0:0')
  })
})

describe('with AP_GUEST_LOGIN=1', () => {
  let p: Platform
  let app: App
  beforeAll(async () => {
    ({ p, app } = await make(true))
  })
  afterAll(() => p.close())

  it('waits for the first owner, so the set-up page stays', async () => {
    expect(await status(app)).toMatchObject({ needsSetup: true, guest: false })
    expect((await visit(app)).status).toBe(403)
    const made = await app.request('/v1/auth/setup', { method: 'POST', headers: json, body: JSON.stringify({ email: 'owner@example.test', password: PASS }) })
    expect(made.status).toBe(201)
    expect(await status(app)).toMatchObject({ needsSetup: false, guest: true })
  })

  it('shows sample work: finished runs, and one that waits for a person', async () => {
    await p.worker.drain()
    const g = await visit(app)
    expect(g.status).toBe(200)
    expect(g.cookie).toMatch(/HttpOnly/i)
    expect(g.body).toMatchObject({ guest: true, memberships: [{ role: 'client-staff', tenantId: GUEST_WORKSPACE }] })
    expect(new Date(g.body.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(2 * 3600_000)
    expect(await (await g.call('GET', '/v1/auth/me')).json()).toMatchObject({ guest: true })
    const o = await (await g.call('GET', '/v1/client/overview')).json() as any
    expect(o.workflows[0].last7Days.done).toBeGreaterThan(0)
    expect(o.openReviews).toBeGreaterThan(0)
    for (const path of ['/v1/client/runs', '/v1/client/costs?days=30', '/v1/reviews']) expect((await g.call('GET', path)).status, path).toBe(200)
  })

  it('sees no other workspace, whatever someone gave the guest account', async () => {
    await p.accounts.createWorkspace({ id: 'real-client', name: 'Real client' }, 'owner')
    const user = (await p.accounts.userByEmail(GUEST_EMAIL))!
    await p.root.query(`insert into memberships (id, user_id, role, tenant_id) values ('m1', $1, 'client-admin', 'real-client'), ('m2', $1, 'agency-owner', null)`, [user.id])
    await p.root.query(`update memberships set role = 'client-admin' where user_id = $1 and tenant_id = $2`, [user.id, GUEST_WORKSPACE])
    const g = await visit(app)
    expect(g.body.memberships).toMatchObject([{ role: 'client-staff', tenantId: GUEST_WORKSPACE }])
    expect((await g.call('GET', '/v1/client/overview', undefined, { 'x-tenant-id': 'real-client' })).status).toBe(403)
    expect(((await (await g.call('GET', '/v1/workspaces')).json()) as any[]).map((w) => w.id)).toEqual([GUEST_WORKSPACE])
    for (const path of ['/v1/members', '/v1/users', '/v1/prompts', '/v1/connections', '/v1/audit']) expect((await g.call('GET', path)).status, path).not.toBe(200)
    await p.root.query(`delete from memberships where id in ('m1', 'm2')`)
  })

  it('changes nothing, and the next guest gets in after the first one tried', async () => {
    const g = await visit(app)
    const review = ((await (await g.call('GET', '/v1/reviews')).json()) as any[])[0]
    const refused: [string, string, unknown?][] = [
      ['POST', `/v1/reviews/${review.id}/answer`, { decision: 'approved' }],
      ['POST', '/v1/workflows/order-intake/runs', { input: {} }],
      ['POST', '/v1/auth/password', { current: '', next: 'another long passphrase' }],
      ['POST', '/v1/auth/two-factor/start', {}],
      ['GET', '/v1/auth/two-factor'],
      ['GET', '/v1/auth/sessions'],
      ['POST', '/v1/auth/sessions/end-others', {}],
    ]
    for (const [m, path, b] of refused) {
      const r = await g.call(m, path, b)
      expect(r.status, `${m} ${path}`).toBe(403)
      expect(((await r.json()) as any).error, `${m} ${path}`).toContain('a guest can look around')
    }
    expect((await p.accounts.userByEmail(GUEST_EMAIL))!.passwordHash).toBeNull()
    expect((await (await g.call('GET', `/v1/reviews/${review.id}`)).json() as any).status).toBe('asked')
    const next = await visit(app)
    expect(next.status).toBe(200)
    expect((await g.call('POST', '/v1/auth/logout', {})).status).toBe(200)
    expect((await next.call('GET', '/v1/client/overview')).status).toBe(200)
  })

  it('is refused on every route that is not on its short list', async () => {
    const g = await visit(app)
    const open: string[] = []
    for (const [route, gate] of Object.entries(ROUTES)) {
      if (gate === 'public' || GUEST_MAY.has(route)) continue
      const [method, path] = route.split(' ') as [string, string]
      if (!path.startsWith('/v1/')) continue
      const r = await g.call(method, path.replace(/:[a-zA-Z]+(\{[^}]*\})?/g, 'x'), method === 'GET' ? undefined : {})
      // a route for other products takes a key and no session at all, so a visitor is not even asked who they are
      if (r.status !== (isKeyGate(gate) ? 401 : 403)) open.push(`${route}: ${r.status}`)
    }
    expect(open).toEqual([])
  })

  it('does not learn who works here: names, notes and the support address are left out', async () => {
    const q = p.root.forTenant(GUEST_WORKSPACE)
    const [rv] = await q.query(`select id, run_id from reviews where status = 'asked' limit 1`)
    await p.services.runs.answerReview(GUEST_WORKSPACE, rv!.id, { decision: 'rejected', comment: 'a private note', by: 'owner@example.test' } as any)
    const g = await visit(app)
    for (const path of [`/v1/client/runs/${rv!.run_id}`, `/v1/reviews/${rv!.id}`, '/v1/client/overview', '/v1/workspaces', '/v1/reviews']) {
      const r = await g.call('GET', path)
      expect(r.status, path).toBe(200)
      expect(await r.text(), path).not.toMatch(/owner@example|a private note|help@agency/)
    }
  })

  it('keeps its address and its visits out of the way of real people', async () => {
    const owner = (await p.accounts.login('owner@example.test', PASS)).principal
    await expect(p.accounts.createUser({ email: GUEST_EMAIL, password: PASS, role: 'agency-owner' })).rejects.toThrow('guest visits')
    await expect(p.accounts.invite({ email: GUEST_EMAIL.toUpperCase(), role: 'agency-owner', by: owner.email })).rejects.toThrow('guest visits')
    await expect(p.accounts.resetLinkFor((await p.accounts.userByEmail(GUEST_EMAIL))!.id, owner.email)).rejects.toThrow('guest visits')
    await p.accounts.requestReset(GUEST_EMAIL)
    expect(await p.root.query('select 1 from password_resets r join users u on u.id = r.user_id where u.email = $1', [GUEST_EMAIL])).toHaveLength(0)
    expect(await p.root.query('select 1 from account_events where actor = $1', [GUEST_EMAIL])).toHaveLength(0)
  })

  it('cannot be started by another site, and is limited per address', async () => {
    expect((await visit(app, { origin: 'https://elsewhere.example.test' })).status).toBe(403)
    const from = { 'x-forwarded-for': '203.0.113.9' }
    for (let i = 0; i < 30; i++) expect((await visit(app, from)).status).toBe(200)
    expect((await visit(app, from)).status).toBe(429)
    expect((await visit(app, { 'x-forwarded-for': '203.0.113.10' })).status).toBe(200)
  })

  it('gets fresh sample orders once the last ones are old, and only once a day', async () => {
    const db = p.root.forTenant(GUEST_WORKSPACE)
    const count = async () => (await db.query('select id from runs')).length
    const before = await count()
    await refreshGuestSamples(p)
    expect(await count()).toBe(before)
    await db.query(`update runs set created_at = created_at - interval '6 days', dedupe_key = 'old:' || id, source_key = 'old:' || id`)
    await refreshGuestSamples(p)
    expect(await count()).toBe(before * 2)
    expect(await db.query(`select 1 from runs where status = 'waiting'`)).toHaveLength(0)
    await refreshGuestSamples(p)
    expect(await count()).toBe(before * 2)
  })

  it('ends when an owner disables the guest account', async () => {
    const g = await visit(app)
    await p.root.query(`update users set status = 'disabled' where email = $1`, [GUEST_EMAIL])
    expect((await g.call('GET', '/v1/client/overview')).status).toBe(401)
    expect((await status(app)).guest).toBe(false)
    expect((await visit(app)).status).toBe(403)
  })
})
