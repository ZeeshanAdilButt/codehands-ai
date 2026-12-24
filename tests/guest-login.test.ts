import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GUEST_EMAIL, GUEST_WORKSPACE } from '@ap/services'
import { createApp, createPlatform, prepareGuest, refreshGuestSamples, type Platform } from '@ap/control-api'

/** "Continue as guest": a look at sample data without an account, that cannot change anything or see anything else. */
const cost = { N: 16, r: 8, p: 1 }
const PASS = 'a long test passphrase'
const json = { 'content-type': 'application/json' }
const make = async (on: boolean) => {
  const p = await createPlatform({ accountCost: cost, env: on ? { AP_GUEST_LOGIN: '1' } : {} })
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
    await db.query(`update runs set created_at = created_at - interval '6 days', dedupe_key = 'old:' || id`)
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
