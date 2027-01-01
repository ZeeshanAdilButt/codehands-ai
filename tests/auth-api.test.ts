import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { MemoryMailer } from '@ap/adapters'
import { parseWorkflowYaml } from '@ap/core'
import { createApp, type Platform } from '@ap/control-api'
import { can, ROLES, type Role } from '@ap/services'
import { ROUTES, isKeyGate, registerRoutes } from '../apps/control-api/src/permissions.ts'
import { T, basicLib, deploy, miniPlatform, runOnce } from './helpers.ts'

const PW = 'correct horse battery'
const COST = { N: 16, r: 8, p: 1 }
let p: Platform
let app: ReturnType<typeof createApp>
const tokens: Record<string, string> = {}

const req = async (token: string | undefined, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const h: Record<string, string> = { 'content-type': 'application/json', ...headers }
  if (token) h.authorization = `Bearer ${token}`
  const res = await app.request(path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = text
  }
  return { status: res.status, body: json, headers: res.headers }
}

const WF = `
workflow: double-it
nodes:
  start: { use: triggers/manual }
  twice: { use: code/double, label: Double the number, in: { n: $.trigger.n } }
edges:
  - start -> twice
`

async function makeUser(email: string, role: Role, tenantId?: string) {
  await p.accounts.createUser({ email, password: PW, role, tenantId })
  const s = await p.accounts.login(email, PW)
  tokens[`${role}:${tenantId ?? '*'}`] = s.token
  return s.token
}

beforeAll(async () => {
  p = await miniPlatform(basicLib, { accountCost: COST, mailer: new MemoryMailer() })
  app = createApp(p, { apiKey: 'svc-key', setupToken: 'let-me-in' })
})
afterAll(() => p.close())

describe('first-run setup', () => {
  it('says setup is needed, refuses a wrong setup token, creates the owner once, and signs them in', async () => {
    const st = await req(undefined, 'GET', '/v1/auth/status')
    expect(st.body).toMatchObject({ needsSetup: true, setupTokenRequired: true, oauth: [], mailConfigured: true })
    expect((await req(undefined, 'POST', '/v1/auth/setup', { email: 'owner@jiffy.test', password: PW })).status).toBe(403)
    expect((await req(undefined, 'POST', '/v1/auth/setup', { email: 'owner@jiffy.test', password: 'weak', setupToken: 'let-me-in' })).body.code).toBe('weak_password')
    const ok = await req(undefined, 'POST', '/v1/auth/setup', { email: 'owner@jiffy.test', name: 'Olive', password: PW, setupToken: 'let-me-in' })
    expect(ok.status).toBe(201)
    expect(ok.body.memberships[0].role).toBe('agency-owner')
    expect(ok.headers.get('set-cookie')).toMatch(/jiffy_session=jfs_[^;]+; .*HttpOnly.*SameSite=Lax/i)
    expect((await req(undefined, 'POST', '/v1/auth/setup', { email: 'two@jiffy.test', password: PW, setupToken: 'let-me-in' })).status).toBe(409)
    expect((await req(undefined, 'GET', '/v1/auth/status')).body.needsSetup).toBe(false)
    tokens['agency-owner:*'] = ok.body.token
  })
})

describe('everyone in place', () => {
  it('sets up two workspaces and one person per role', async () => {
    const owner = tokens['agency-owner:*']
    expect((await req(owner, 'PATCH', `/v1/workspaces/${T}`, { name: 'Acme Foods' })).status).toBe(200) // the test platform already made it
    expect((await req(owner, 'POST', '/v1/workspaces', { id: 'beta', name: 'Beta Parts' })).status).toBe(201)
    await makeUser('builder@jiffy.test', 'agency-builder')
    await makeUser('admin@acme.test', 'client-admin', T)
    await makeUser('staff@acme.test', 'client-staff', T)
    await makeUser('admin@beta.test', 'client-admin', 'beta')
    expect(Object.keys(tokens)).toHaveLength(5)
    await p.accounts.createUser({ email: 'pw@beta.test', password: PW, role: 'client-staff', tenantId: 'beta' })
  })
})

describe('sign in', () => {
  it('logs in by cookie or by bearer, reads who I am, and signs out', async () => {
    const r = await req(undefined, 'POST', '/v1/auth/login', { email: 'ADMIN@acme.test', password: PW })
    expect(r.status).toBe(200)
    const cookie = r.headers.get('set-cookie')!.split(';')[0]
    const me = await app.request('/v1/auth/me', { headers: { cookie } })
    expect((await me.json()).user.email).toBe('admin@acme.test')
    expect((await req(r.body.token, 'GET', '/v1/auth/me')).status).toBe(200)
    expect((await req(r.body.token, 'POST', '/v1/auth/logout')).status).toBe(200)
    expect((await req(r.body.token, 'GET', '/v1/auth/me')).status).toBe(401)
    expect((await app.request('/v1/auth/me', { headers: { cookie } })).status).toBe(401)
  })

  it('answers 401 for a wrong password, for no credentials, and for a made-up token; 429 after many tries', async () => {
    expect((await req(undefined, 'POST', '/v1/auth/login', { email: 'admin@acme.test', password: 'wrong wrong wrong' })).status).toBe(401)
    expect((await req(undefined, 'GET', '/v1/runs', undefined, { 'x-tenant-id': T })).status).toBe(401)
    expect((await req('jfs_made_up', 'GET', '/v1/runs', undefined, { 'x-tenant-id': T })).status).toBe(401)
    expect((await req('svc-key-wrong', 'GET', '/v1/runs', undefined, { 'x-tenant-id': T })).status).toBe(401)
    let last = 0
    for (let i = 0; i < 9; i++) last = (await req(undefined, 'POST', '/v1/auth/login', { email: 'victim@acme.test', password: 'guess guess guess' })).status
    expect(last).toBe(429)
  })

  it('refuses a cookie used from a foreign origin on a write, accepts our own, and ignores origin for a bearer token', async () => {
    const r = await req(undefined, 'POST', '/v1/auth/login', { email: 'staff@acme.test', password: PW })
    const cookie = r.headers.get('set-cookie')!.split(';')[0]
    const write = (origin: string) => app.request('/v1/auth/password', { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: JSON.stringify({ current: 'x', next: 'y' }) })
    expect((await write('https://evil.example')).status).toBe(403)
    expect((await write('http://localhost')).status).toBe(401) // got past the origin check; the password is wrong
  })

  it('changes the password and lists and revokes sessions', async () => {
    const a = await req(undefined, 'POST', '/v1/auth/login', { email: 'pw@beta.test', password: PW })
    await req(undefined, 'POST', '/v1/auth/login', { email: 'pw@beta.test', password: PW })
    const list = (await req(a.body.token, 'GET', '/v1/auth/sessions')).body
    expect(list.length).toBeGreaterThanOrEqual(2)
    expect(list.filter((s: any) => s.current)).toHaveLength(1)
    const other = list.find((s: any) => !s.current)
    expect((await req(a.body.token, 'DELETE', `/v1/auth/sessions/${other.id}`)).status).toBe(200)
    expect((await req(a.body.token, 'DELETE', `/v1/auth/sessions/${other.id}`)).status).toBe(404)
    expect((await req(a.body.token, 'POST', '/v1/auth/password', { current: PW, next: 'a new long passphrase' })).status).toBe(200)
    expect((await req(undefined, 'POST', '/v1/auth/login', { email: 'pw@beta.test', password: 'a new long passphrase' })).status).toBe(200)
    expect((await req(undefined, 'POST', '/v1/auth/login', { email: 'pw@beta.test', password: PW })).status).toBe(401)
  })
})

describe('routes', () => {
  it('every /v1 route has a gate, and no gate is left over', () => {
    const real = new Set(app.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`))
    expect([...real].filter((k) => k.split(' ')[1].startsWith('/v1/') && !(k in ROUTES)).sort()).toEqual([])
    expect(Object.keys(ROUTES).filter((k) => !real.has(k)).sort()).toEqual([])
  })

  it('refuses to serve a route that has no gate (fail closed)', async () => {
    const stray = createApp(p, { apiKey: 'svc-key' })
    stray.get('/v1/oops', (c) => c.json({ leaked: true }))
    const r = await stray.request('/v1/oops', { headers: { authorization: 'Bearer svc-key', 'x-tenant-id': T } })
    expect(r.status).toBe(503)
    expect(await r.text()).not.toContain('leaked')
  })

  it('every route against every role: 403 exactly when the role lacks the permission, 401 with no credentials', async () => {
    const principals: { name: string; role: Role; token: string }[] = [
      { name: 'owner', role: 'agency-owner', token: tokens['agency-owner:*'] },
      { name: 'builder', role: 'agency-builder', token: tokens['agency-builder:*'] },
      { name: 'client admin', role: 'client-admin', token: tokens[`client-admin:${T}`] },
      { name: 'client staff', role: 'client-staff', token: tokens[`client-staff:${T}`] },
    ]
    const wrong: string[] = []
    let pairs = 0
    for (const [key, gate] of Object.entries(ROUTES)) {
      const [method, pattern] = key.split(' ')
      const path = pattern.replace(/:[A-Za-z]+/g, 'x')
      if (gate === 'public') continue
      // no credentials at all
      const anon = await req(undefined, method, path, method === 'GET' ? undefined : {}, { 'x-tenant-id': T })
      if (anon.status !== 401) wrong.push(`${key} with no sign-in gave ${anon.status}`)
      // a route for other products takes a key with a scope and no role: tests/api-keys-guard.test.ts checks those
      if (isKeyGate(gate)) continue
      // the machine key, in each role it may claim
      for (const role of ROLES) {
        if (gate === 'session') continue
        const r = await req('svc-key', method, path, method === 'GET' ? undefined : {}, { 'x-tenant-id': T, 'x-role': role })
        const want = can(role, gate.perm, { allowPrompts: true })
        if ((r.status === 403) === want) wrong.push(`${key} as service key ${role}: ${r.status}, allowed should be ${want}`)
        pairs++
      }
      for (const who of principals) {
        if (gate === 'session') continue
        const r = await req(who.token, method, path, method === 'GET' ? undefined : {}, { 'x-tenant-id': T })
        const want = gate.tenantless ? can(who.role, gate.perm, { allowPrompts: false }) : can(who.role, gate.perm, { allowPrompts: false })
        if (r.status === 401) wrong.push(`${key} as ${who.name}: 401`)
        else if ((r.status === 403) === want) wrong.push(`${key} as ${who.name}: ${r.status}, allowed should be ${want}`)
        pairs++
      }
    }
    expect(wrong).toEqual([])
    expect(pairs).toBeGreaterThan(300)
  })

  it('a client admin gets prompts only after the owner allows them for that workspace', async () => {
    const admin = tokens[`client-admin:${T}`]
    const owner = tokens['agency-owner:*']
    expect((await req(admin, 'GET', '/v1/prompts', undefined, { 'x-tenant-id': T })).status).toBe(403)
    expect((await req(admin, 'PATCH', `/v1/workspaces/${T}`, { allowPrompts: true }, { 'x-tenant-id': T })).status).toBe(403)
    expect((await req(owner, 'PATCH', `/v1/workspaces/${T}`, { allowPrompts: true })).status).toBe(200)
    // the flag travels with the seat; a new session sees it
    const fresh = (await req(undefined, 'POST', '/v1/auth/login', { email: 'admin@acme.test', password: PW })).body.token
    expect((await req(fresh, 'GET', '/v1/prompts', undefined, { 'x-tenant-id': T })).status).toBe(200)
    expect((await req(tokens[`client-staff:${T}`], 'GET', '/v1/prompts', undefined, { 'x-tenant-id': T })).status).toBe(403)
    await req(owner, 'PATCH', `/v1/workspaces/${T}`, { allowPrompts: false })
  })

  it('checks the rule of the route that runs when two routes overlap', async () => {
    registerRoutes({ 'POST /v1/zz/fixed': { perm: 'live.promote' }, 'POST /v1/zz/:x': { perm: 'status.read' } })
    try {
      const overlap = createApp(p)
      overlap.post('/v1/zz/fixed', (c) => c.json({ ran: 'fixed' }))
      overlap.post('/v1/zz/:x', (c) => c.json({ ran: 'x' }))
      const headers = { authorization: `Bearer ${tokens[`client-staff:${T}`]}`, 'x-tenant-id': T }
      expect((await overlap.request('/v1/zz/fixed', { method: 'POST', headers })).status).toBe(403)
      expect((await overlap.request('/v1/zz/other', { method: 'POST', headers })).status).toBe(200)
    } finally {
      delete ROUTES['POST /v1/zz/fixed']
      delete ROUTES['POST /v1/zz/:x']
    }
  })

  it('only an owner puts a bundle live; a builder may use the other labels', async () => {
    const builder = tokens['agency-builder:*']
    const live = await req(builder, 'POST', '/v1/workflows/x/labels', { label: 'live', bundleId: 'b' }, { 'x-tenant-id': T })
    expect(live.status).toBe(403)
    expect(live.body.error).toMatch(/owner/)
    expect((await req(builder, 'POST', '/v1/workflows/x/labels', { label: 'staging', bundleId: 'b' }, { 'x-tenant-id': T })).status).not.toBe(403)
    expect((await req(builder, 'POST', '/v1/workflows/x/rollback', {}, { 'x-tenant-id': T })).status).toBe(403)
  })

  it('a canary takes live runs, so only an owner sets one', async () => {
    const canary = { label: 'canary', bundleId: 'b', splitPercent: 100 }
    const builder = await req(tokens['agency-builder:*'], 'POST', '/v1/workflows/x/labels', canary, { 'x-tenant-id': T })
    expect(builder.status).toBe(403)
    expect(builder.body.error).toMatch(/owner/)
    expect((await req(tokens['agency-owner:*'], 'POST', '/v1/workflows/x/labels', canary, { 'x-tenant-id': T })).status).not.toBe(403)
  })
})

describe('workspaces keep clients apart', () => {
  it('a client user sees only their workspace, whatever header they send', async () => {
    const acme = tokens[`client-admin:${T}`]
    expect((await req(acme, 'GET', '/v1/client/overview')).status).toBe(200) // the header is optional: one seat
    expect((await req(acme, 'GET', '/v1/client/overview', undefined, { 'x-tenant-id': 'beta' })).status).toBe(403)
    expect((await req(acme, 'GET', '/v1/client/overview', undefined, { 'x-tenant-id': 'does-not-exist' })).status).toBe(403)
    expect((await req(acme, 'GET', '/v1/reviews', undefined, { 'x-tenant-id': 'beta' })).status).toBe(403)
    expect((await req(acme, 'GET', '/v1/workspaces')).body.map((w: any) => w.id)).toEqual([T])
    const owner = tokens['agency-owner:*']
    expect((await req(owner, 'GET', '/v1/workspaces')).body.map((w: any) => w.id).sort()).toEqual(['beta', T].sort())
    expect((await req(owner, 'GET', '/v1/client/overview')).status).toBe(400) // an agency person must pick
    expect((await req(owner, 'GET', '/v1/client/overview', undefined, { 'x-tenant-id': 'nope' })).status).toBe(404)
  })

  it('a suspended workspace shuts its clients out but not the agency', async () => {
    const owner = tokens['agency-owner:*']
    await req(owner, 'PATCH', '/v1/workspaces/beta', { status: 'suspended' })
    const beta = tokens['client-admin:beta']
    expect((await req(beta, 'GET', '/v1/client/overview')).status).toBe(403)
    expect((await req(owner, 'GET', '/v1/client/overview', undefined, { 'x-tenant-id': 'beta' })).status).toBe(200)
    await req(owner, 'PATCH', '/v1/workspaces/beta', { status: 'active' })
    // the seat caches the flag only for the life of the session lookup, so the change shows at once
    expect((await req(beta, 'GET', '/v1/client/overview')).status).toBe(200)
  })

  it('the database refuses another tenant even if a handler asked for it', async () => {
    await deploy(p, WF, T)
    await deploy(p, WF, 'beta')
    await runOnce(p, 'double-it', { n: 2 }, T)
    await runOnce(p, 'double-it', { n: 3 }, 'beta')
    const rows = await p.root.forTenant(T).query('select input from runs')
    expect(rows.map((r) => r.input.n)).toEqual([2])
    const acme = tokens[`client-admin:${T}`]
    const mine = (await req(acme, 'GET', '/v1/client/runs')).body
    expect(mine).toHaveLength(1)
    const beta = tokens['client-admin:beta']
    const theirs = (await req(beta, 'GET', '/v1/client/runs')).body
    expect(theirs).toHaveLength(1)
    expect(theirs[0].id).not.toBe(mine[0].id)
    // a run id from the other workspace is simply not found
    expect((await req(acme, 'GET', `/v1/client/runs/${theirs[0].id}`)).status).toBe(404)
  })
})

describe('what a role may do with runs', () => {
  it('a replay with its own prompt text needs the right to write prompts', async () => {
    const source = (await req(tokens['agency-owner:*'], 'GET', '/v1/runs?workflow=double-it&limit=1', undefined, { 'x-tenant-id': T })).body[0]
    const replay = (token: string, body: object) => req(token, 'POST', `/v1/runs/${source.id}/replay`, body, { 'x-tenant-id': T })
    const admin = tokens[`client-admin:${T}`]
    expect((await replay(admin, { promptTexts: { 'code/double': 'Write a long poem' } })).status).toBe(403)
    expect((await replay(admin, {})).status).toBe(200)
    expect((await replay(admin, { promptTexts: {} })).status).toBe(200)
    expect((await replay(tokens['agency-builder:*'], { promptTexts: { 'code/double': 'x' } })).status).not.toBe(403)
  })

  it('a replay on another version than the run had is for those who build', async () => {
    const source = (await req(tokens['agency-owner:*'], 'GET', '/v1/runs?workflow=double-it&limit=1', undefined, { 'x-tenant-id': T })).body[0]
    // a version that is not live: made, but not put on any label
    const draft = await p.services.deployments.createBundle(T, { workflow: 'double-it', ir: parseWorkflowYaml(WF), codeRef: 'draft' })
    const replay = (token: string, body: object, id = source.id) => req(token, 'POST', `/v1/runs/${id}/replay`, body, { 'x-tenant-id': T })
    const admin = tokens[`client-admin:${T}`]
    expect((await replay(admin, { bundleId: draft.id })).status).toBe(403)
    // the version the run had is the ordinary replay, and a run that does not exist is not found, not refused
    expect((await replay(admin, { bundleId: source.bundleId })).status).toBe(200)
    expect((await replay(admin, { bundleId: draft.id }, 'run_does_not_exist')).status).toBe(404)
    // the agency may try any version of the workflow
    expect((await replay(tokens['agency-builder:*'], { bundleId: draft.id })).status).toBe(200)
  })

  it('client staff start the live version only', async () => {
    const staff = tokens[`client-staff:${T}`]
    const start = (body: object) => req(staff, 'POST', '/v1/workflows/double-it/runs', body, { 'x-tenant-id': T })
    for (const label of ['draft', 'staging', 'canary']) expect((await start({ input: { n: 1 }, label })).status, label).toBe(403)
    expect((await start({ input: { n: 1 }, label: 'live' })).status).toBe(202)
    expect((await start({ input: { n: 1 } })).status).toBe(202)
  })
})

describe('invitations and members over the API', () => {
  let staffLink: string
  it('an owner invites a client admin; a client admin invites staff into their own workspace only', async () => {
    const owner = tokens['agency-owner:*']
    const inv = await req(owner, 'POST', '/v1/invitations', { email: 'lead@acme.test', role: 'client-admin', workspace: T })
    expect(inv.status).toBe(201)
    expect(inv.body.link).toContain('/accept-invite?token=')
    const admin = tokens[`client-admin:${T}`]
    const ok = await req(admin, 'POST', '/v1/invitations', { email: 'temp@acme.test', role: 'client-staff' })
    expect(ok.status).toBe(201)
    staffLink = ok.body.link
    expect((await req(admin, 'POST', '/v1/invitations', { email: 'x@beta.test', role: 'client-staff', workspace: 'beta' })).status).toBe(403)
    expect((await req(admin, 'POST', '/v1/invitations', { email: 'x@jiffy.test', role: 'agency-builder' })).status).toBe(403)
    expect((await req(tokens['agency-builder:*'], 'POST', '/v1/invitations', { email: 'x@acme.test', role: 'client-staff', workspace: T })).status).toBe(403)
    expect((await req(tokens[`client-staff:${T}`], 'GET', '/v1/invitations')).status).toBe(403)
    // each sees only their own
    expect((await req(admin, 'GET', '/v1/invitations')).body.map((i: any) => i.email).sort()).toEqual(['lead@acme.test', 'temp@acme.test'])
    expect((await req(tokens['client-admin:beta'], 'GET', '/v1/invitations')).body).toEqual([])
  })

  it('the invited person reads the invitation and accepts with a password, without signing in first', async () => {
    const token = staffLink.split('token=')[1]
    expect((await req(undefined, 'GET', `/v1/auth/invitations/${token}`)).body).toMatchObject({ email: 'temp@acme.test', role: 'client-staff', workspaceName: 'Acme Foods' })
    const acc = await req(undefined, 'POST', `/v1/auth/invitations/${token}/accept`, { name: 'Temp', password: PW })
    expect(acc.status).toBe(201)
    expect(acc.body.memberships[0]).toMatchObject({ role: 'client-staff', tenantId: T })
    expect((await req(undefined, 'GET', `/v1/auth/invitations/${token}`)).status).toBe(404)
  })

  it('a client admin manages their own people and no one else', async () => {
    const admin = tokens[`client-admin:${T}`]
    const mine = (await req(admin, 'GET', '/v1/members')).body
    expect(mine.map((m: any) => m.email).sort()).toEqual(['admin@acme.test', 'staff@acme.test', 'temp@acme.test'])
    const temp = mine.find((m: any) => m.email === 'temp@acme.test')
    const self = mine.find((m: any) => m.email === 'admin@acme.test')
    expect((await req(admin, 'PUT', `/v1/members/${self.membershipId}`, { role: 'client-staff' })).status).toBe(409)
    expect((await req(admin, 'PUT', `/v1/members/${temp.membershipId}`, { role: 'agency-owner' })).status).toBe(403)
    expect((await req(admin, 'PUT', `/v1/members/${temp.membershipId}`, { role: 'client-admin' })).status).toBe(200)
    const other = (await req(tokens['agency-owner:*'], 'GET', '/v1/members?workspace=beta')).body[0]
    expect((await req(admin, 'DELETE', `/v1/members/${other.membershipId}`)).status).toBe(404)
    expect((await req(admin, 'DELETE', `/v1/members/${temp.membershipId}`)).status).toBe(200)
    const all = (await req(tokens['agency-owner:*'], 'GET', '/v1/members')).body
    expect(all.some((m: any) => m.role === 'agency-owner')).toBe(true)
  })
})

describe('password reset without a mail server', () => {
  it('holds the link for the owner, who reads it from the outbox and the person sets a new password', async () => {
    const p2 = await miniPlatform(basicLib, { accountCost: COST })
    const app2 = createApp(p2, { apiKey: 'k2' })
    const call = async (method: string, path: string, body?: unknown, h: Record<string, string> = {}) => {
      const r = await app2.request(path, { method, headers: { 'content-type': 'application/json', ...h }, body: body === undefined ? undefined : JSON.stringify(body) })
      return { status: r.status, body: await r.json().catch(() => null) }
    }
    expect((await call('GET', '/v1/auth/status')).body.mailConfigured).toBe(false)
    const setup = await call('POST', '/v1/auth/setup', { email: 'o@x.test', password: PW })
    const owner = { authorization: `Bearer ${setup.body.token}` }
    expect((await call('POST', '/v1/auth/password-reset/request', { email: 'o@x.test' })).status).toBe(202)
    expect((await call('POST', '/v1/auth/password-reset/request', { email: 'nobody@x.test' })).status).toBe(202)
    const outbox = (await call('GET', '/v1/outbox', undefined, owner)).body
    expect(outbox).toHaveLength(1)
    const token = outbox[0].link.split('token=')[1]
    expect((await call('POST', '/v1/auth/password-reset/confirm', { token, password: 'my new passphrase 1' })).status).toBe(200)
    expect((await call('GET', '/v1/auth/me', undefined, owner)).status).toBe(401) // old sessions ended
    expect((await call('POST', '/v1/auth/login', { email: 'o@x.test', password: 'my new passphrase 1' })).status).toBe(200)
    // the owner can also make a link by hand
    const id = (await call('GET', '/v1/users', undefined, { authorization: 'Bearer k2', 'x-tenant-id': 't', 'x-role': 'agency-owner' })).body[0].id
    expect((await call('POST', `/v1/users/${id}/reset-link`, {}, { authorization: 'Bearer k2', 'x-tenant-id': 't', 'x-role': 'agency-owner' })).body.link).toContain('/reset-password?token=')
    await p2.close()
  })
})

describe('health', () => {
  it('liveness needs nothing; readiness checks the database and migrations', async () => {
    expect((await app.request('/healthz')).status).toBe(200)
    const r = await app.request('/readyz')
    expect(r.status).toBe(200)
    expect(await r.json()).toMatchObject({ ok: true, database: 'up' })
  })
  it('readiness fails while a migration is missing', async () => {
    await p.root.query('delete from schema_migrations where id = 100')
    const r = await app.request('/readyz')
    expect(r.status).toBe(503)
    expect((await r.json()).missingMigrations).toEqual([100])
    await p.root.query(`insert into schema_migrations (id, name) values (100, 'accounts and workspaces')`)
  })
})
