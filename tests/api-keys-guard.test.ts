import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createApp, type Platform } from '@ap/control-api'
import type { ApiKey, Role } from '@ap/services'
import { KEY_REFUSED } from '../apps/control-api/src/auth.ts'
import { ROUTES, keyOf, registerRoutes } from '../apps/control-api/src/permissions.ts'
import { T, miniPlatform } from './helpers.ts'

/**
 * The guard for keys of other products. No route under /v1/x exists yet, so this test mounts two of its own and
 * registers their gates, the way the later routes will.
 */
const PW = 'correct horse battery'
const COST = { N: 16, r: 8, p: 1 }
const B = 'beta'
const SVC = 'svc-key'
const GATES = { 'GET /v1/x/ping': { key: 'documents.read' }, 'POST /v1/x/say': { key: 'chat' }, 'GET /v1/zz/not-for-keys': { perm: 'status.read' } } as const

let at = new Date('2027-03-01T10:00:00Z').getTime()
const clock = { now: () => new Date(at) }

let p: Platform
let app: ReturnType<typeof createApp>
const sessions: Record<string, string> = {}
let keyA: ApiKey & { key: string }
let keyB: ApiKey & { key: string }

const call = async (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = text
  }
  return { status: res.status, body: json }
}
const bearer = (token: string, more: Record<string, string> = {}) => ({ authorization: `Bearer ${token}`, ...more })
const ping = (token?: string, more: Record<string, string> = {}) => call('GET', '/v1/x/ping', token === undefined ? more : bearer(token, more))

async function person(email: string, role: Role, tenantId?: string) {
  await p.accounts.createUser({ email, password: PW, role, tenantId })
  sessions[email] = (await p.accounts.login(email, PW)).token
  return sessions[email]!
}

beforeAll(async () => {
  p = await miniPlatform([], { accountCost: COST, clock })
  await p.accounts.createWorkspace({ id: B, name: 'Beta Parts' }, 'test')
  registerRoutes(GATES)
  app = createApp(p, { apiKey: SVC })
  // what a route for other products looks like: it reads the key's caller and the workspace the guard chose
  app.get('/v1/x/ping', async (c) => c.json({ tenant: c.get('tenant'), actor: c.get('actor'), role: c.get('role'), caller: keyOf(c), names: (await p.apiKeys.list(c.get('tenant'))).map((k) => k.name) }))
  app.post('/v1/x/say', (c) => c.json({ said: true, customer: keyOf(c).customer }))
  app.get('/v1/zz/not-for-keys', (c) => c.json(keyOf(c)))

  await person('owner@agency.test', 'agency-owner')
  await person('builder@agency.test', 'agency-builder')
  await person('admin@acme.test', 'client-admin', T)
  await person('staff@acme.test', 'client-staff', T)
  await person('admin@beta.test', 'client-admin', B)
  keyA = await p.apiKeys.create(T, { name: 'Acme shop', scopes: ['documents.read'], customer: 'cust-1', assistants: ['help'] }, 'test')
  keyB = await p.apiKeys.create(B, { name: 'Beta portal', scopes: ['documents.read', 'chat'], view: 'admin' }, 'test')
})
afterAll(async () => {
  for (const k of Object.keys(GATES)) delete ROUTES[k]
  await p.close()
})

describe('a key on a route made for other products', () => {
  it('opens the route when it holds the scope, and the caller carries what the key is and may do', async () => {
    const r = await ping(keyA.key)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ tenant: T, actor: `key:${keyA.id}`, role: 'client-staff', names: ['Acme shop'] })
    expect(r.body.caller).toEqual({ kind: 'key', role: 'client-staff', memberships: [], id: keyA.id, scopes: ['documents.read'], customer: 'cust-1', view: 'customer', assistants: ['help'], bases: null })
    // nothing of the key itself travels on
    expect(JSON.stringify(r.body)).not.toContain(keyA.key.split('.')[2])
    const b = await ping(keyB.key)
    expect(b.body).toMatchObject({ tenant: B, names: ['Beta portal'], caller: { id: keyB.id, view: 'admin', customer: null, assistants: null } })
  })

  it('answers 403 when the key does not hold the scope of the route', async () => {
    const r = await call('POST', '/v1/x/say', bearer(keyA.key), {})
    expect(r).toEqual({ status: 403, body: { error: 'this key does not have the scope chat' } })
    expect((await call('POST', '/v1/x/say', bearer(keyB.key), {})).body).toEqual({ said: true, customer: null })
  })

  it('takes the workspace from the key: an x-tenant-id header changes nothing, not even a badly written one', async () => {
    for (const header of [B, T, 'nowhere', 'not a workspace!']) {
      const r = await ping(keyA.key, { 'x-tenant-id': header })
      expect(r.status, header).toBe(200)
      expect(r.body).toMatchObject({ tenant: T, names: ['Acme shop'] })
    }
    // x-role and x-actor are for the shared API key only
    const r = await ping(keyA.key, { 'x-role': 'agency-owner', 'x-actor': 'somebody' })
    expect(r.body).toMatchObject({ role: 'client-staff', actor: `key:${keyA.id}` })
  })

  it('gives one and the same 401 for an unknown, cut, rewritten, revoked or expired key', async () => {
    const [ws, id, secret] = keyA.key.slice(4).split('.') as [string, string, string]
    const revoked = await p.apiKeys.create(T, { name: 'Revoked', scopes: ['documents.read'] }, 'test')
    await p.apiKeys.revoke(T, revoked.id, 'test')
    const expired = await p.apiKeys.create(T, { name: 'Expired', scopes: ['documents.read'], expiresAt: new Date(at + 60_000).toISOString() }, 'test')
    expect((await ping(expired.key)).status).toBe(200)
    at += 60_000
    const refused: Record<string, string> = {
      unknown: `chk_${ws}.key_nobody.${secret}`,
      'wrong secret': `chk_${ws}.${id}.${secret.slice(0, -1)}${secret.endsWith('x') ? 'y' : 'x'}`,
      'no dot': `chk_${ws}${id}${secret}`,
      'only the prefix': 'chk_',
      // the key of workspace A, with workspace B written into it
      'other workspace': `chk_${B}.${id}.${secret}`,
      'other workspace, its key id': `chk_${B}.${keyB.id}.${secret}`,
      revoked: revoked.key,
      expired: expired.key,
    }
    for (const [what, key] of Object.entries(refused)) expect(await ping(key), what).toEqual({ status: 401, body: { error: KEY_REFUSED } })
    // with the header of the other workspace as well: still nothing
    expect(await ping(`chk_${B}.${id}.${secret}`, { 'x-tenant-id': B })).toEqual({ status: 401, body: { error: KEY_REFUSED } })
  })

  it('accepts nothing else: no sign-in, a session, a session cookie, the shared API key, a webhook token', async () => {
    const owner = sessions['owner@agency.test']!
    const others: Record<string, Record<string, string>> = {
      nothing: {},
      'a session': bearer(owner, { 'x-tenant-id': T }),
      'a session cookie': { cookie: `jiffy_session=${owner}`, 'x-tenant-id': T },
      'the shared API key': bearer(SVC, { 'x-tenant-id': T, 'x-role': 'agency-owner' }),
      'a webhook token': bearer('jfw_abc', { 'x-tenant-id': T }),
      'not a bearer': { authorization: keyA.key },
    }
    for (const [what, headers] of Object.entries(others)) expect(await call('GET', '/v1/x/ping', headers), what).toEqual({ status: 401, body: { error: KEY_REFUSED } })
    // the same people may call their own routes
    expect((await call('GET', '/v1/api-keys', bearer(owner, { 'x-tenant-id': T }))).status).toBe(200)
  })

  it('refuses the key of a suspended workspace, and takes it again when the workspace is active', async () => {
    await p.accounts.updateWorkspace(B, { status: 'suspended' }, 'test')
    expect(await ping(keyB.key)).toEqual({ status: 403, body: { error: 'this workspace is suspended' } })
    expect((await ping(keyA.key)).status).toBe(200)
    await p.accounts.updateWorkspace(B, { status: 'active' }, 'test')
    expect((await ping(keyB.key)).status).toBe(200)
  })

  it('writes when the key was last used, once a minute at most', async () => {
    const k = await p.apiKeys.create(T, { name: 'Watched', scopes: ['documents.read'] }, 'test')
    const last = async () => (await p.apiKeys.list(T)).find((x) => x.id === k.id)!.lastUsedAt
    expect(await last()).toBeNull()
    // a refused call with its id is not a use
    await ping(`${k.key}x`)
    expect(await last()).toBeNull()
    const first = new Date(at).toISOString()
    expect((await ping(k.key)).status).toBe(200)
    expect(await last()).toBe(first)
    at += 30_000
    await ping(k.key)
    expect(await last()).toBe(first)
    at += 30_000
    await ping(k.key)
    expect(await last()).toBe(new Date(at).toISOString())
  })
})

describe('a key on any other route', () => {
  it('is refused on routes for people, for a session and for the shared API key, whatever its scopes', async () => {
    const all = await p.apiKeys.create(T, { name: 'Everything', scopes: ['documents.read', 'documents.write', 'settings.read', 'settings.write', 'chat'], view: 'admin' }, 'test')
    const routes: [string, string][] = [['GET', '/v1/runs'], ['GET', '/v1/knowledge'], ['GET', '/v1/api-keys'], ['POST', '/v1/api-keys'], ['DELETE', `/v1/api-keys/${all.id}`], ['GET', '/v1/auth/me'], ['GET', '/v1/workspaces'], ['GET', '/v1/audit'], ['POST', '/v1/ingress/orders']]
    for (const [method, path] of routes) {
      const r = await call(method, path, bearer(all.key, { 'x-tenant-id': T, 'x-role': 'agency-owner' }), method === 'GET' ? undefined : {})
      expect(r.status, `${method} ${path}`).toBe(401)
      expect(r.body.error).toMatch(/opens only the routes made for them/)
    }
    expect((await p.apiKeys.check(all.key))?.revokedAt).toBeNull()
  })

  it('is refused there also when a good session cookie comes with it', async () => {
    const cookie = `jiffy_session=${sessions['owner@agency.test']}`
    expect((await call('GET', '/v1/runs', { cookie, 'x-tenant-id': T })).status).toBe(200)
    const r = await call('GET', '/v1/runs', { ...bearer(keyA.key), cookie, 'x-tenant-id': T })
    expect(r.status).toBe(401)
  })

  it('a handler that asks for the key caller behind another gate is refused', async () => {
    const r = await call('GET', '/v1/zz/not-for-keys', bearer(sessions['staff@acme.test']!, { 'x-tenant-id': T }))
    expect(r.status).toBe(403)
    expect(r.body.error).toMatch(/another product/)
  })
})

describe('making, listing and revoking keys (the routes for people)', () => {
  const as = (email: string, tenant = T) => bearer(sessions[email]!, { 'x-tenant-id': tenant })

  it('the owner and the client admin may; a builder and client staff may not', async () => {
    for (const email of ['builder@agency.test', 'staff@acme.test']) {
      expect((await call('GET', '/v1/api-keys', as(email))).status, email).toBe(403)
      expect((await call('POST', '/v1/api-keys', as(email), { name: 'x', scopes: ['chat'] })).status, email).toBe(403)
      expect((await call('DELETE', `/v1/api-keys/${keyA.id}`, as(email))).status, email).toBe(403)
    }
    expect((await call('GET', '/v1/api-keys', as('owner@agency.test'))).status).toBe(200)
    expect((await call('GET', '/v1/api-keys', as('admin@acme.test'))).status).toBe(200)
    // a client admin of one workspace has no say in another
    expect((await call('GET', '/v1/api-keys', as('admin@beta.test', T))).status).toBe(403)
    expect((await call('GET', '/v1/api-keys')).status).toBe(401)
  })

  it('answers the whole key once; the list never has it, and the key works', async () => {
    // a key hands on only what its maker may do in the console: a client's admin reads no documents and changes no assistant there
    for (const scopes of [['chat'], ['documents.read'], ['settings.read'], ['documents.write', 'settings.write']]) {
      const no = await call('POST', '/v1/api-keys', as('admin@acme.test'), { name: 'Help widget', scopes })
      expect(no.status, scopes.join()).toBe(403)
      expect(no.body.error, scopes.join()).toContain('Ask the agency owner to make the key')
    }
    expect((await call('GET', '/v1/api-keys', as('owner@agency.test'))).body.keys.filter((k: { name: string }) => k.name === 'Help widget')).toEqual([])
    const made = await call('POST', '/v1/api-keys', as('owner@agency.test'), { name: 'Help widget', scopes: ['chat', 'documents.read'], customer: 'cust-2', turnsPerDay: 100, expiresAt: '2027-06-01T00:00:00Z' })
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({ name: 'Help widget', scopes: ['documents.read', 'chat'], customer: 'cust-2', view: 'customer', turnsPerDay: 100, expiresAt: '2027-06-01T00:00:00.000Z', createdBy: 'owner@agency.test', revokedAt: null })
    expect(made.body.key).toMatch(new RegExp(`^chk_${T}\\.${made.body.id}\\.`))
    expect(made.body.hash).toBeUndefined()
    const secret = made.body.key.split('.')[2] as string

    const list = await call('GET', '/v1/api-keys', as('owner@agency.test'))
    expect(list.body.scopes).toEqual(['documents.read', 'documents.write', 'settings.read', 'settings.write', 'chat'])
    expect(list.body.views).toEqual(['customer', 'admin'])
    const mine = list.body.keys.find((k: ApiKey) => k.id === made.body.id)
    expect(mine).toMatchObject({ name: 'Help widget', start: made.body.key.slice(0, made.body.start.length), turnsToday: 0 })
    expect(mine.key).toBeUndefined()
    expect(mine.hash).toBeUndefined()
    expect(JSON.stringify(list.body)).not.toContain(secret)
    expect(list.body.keys.every((k: ApiKey) => k.tenantId === T)).toBe(true)

    expect((await ping(made.body.key)).body).toMatchObject({ tenant: T, caller: { id: made.body.id, customer: 'cust-2' } })
  })

  it('says plainly what is wrong with a key that cannot be made', async () => {
    const owner = as('owner@agency.test')
    const none = await call('POST', '/v1/api-keys', owner, { name: 'x', scopes: [] })
    expect(none.status).toBe(400)
    expect(none.body.error).toMatch(/at least one scope/)
    const unknown = await call('POST', '/v1/api-keys', owner, { name: 'x', scopes: ['admin'] })
    expect(unknown.status).toBe(400)
    expect(unknown.body.error).toMatch(/unknown scope "admin"/)
    expect((await call('POST', '/v1/api-keys', owner, { scopes: ['chat'] })).status).toBe(400)
    expect((await call('POST', '/v1/api-keys', owner, { name: 'x', scopes: ['chat'], expiresAt: '2020-01-01T00:00:00Z' })).status).toBe(400)
  })

  it('revokes a key of its own workspace only; from then on the key opens nothing; both are in the audit log', async () => {
    const made = (await call('POST', '/v1/api-keys', as('owner@agency.test'), { name: 'Old site', scopes: ['documents.read'] })).body
    expect((await ping(made.key)).status).toBe(200)
    // from the other workspace it is not there
    expect((await call('DELETE', `/v1/api-keys/${made.id}`, as('admin@beta.test', B))).status).toBe(404)
    expect((await ping(made.key)).status).toBe(200)

    const gone = await call('DELETE', `/v1/api-keys/${made.id}`, as('admin@acme.test'))
    expect(gone.status).toBe(200)
    expect(gone.body).toMatchObject({ id: made.id, revokedAt: new Date(at).toISOString() })
    expect(await ping(made.key)).toEqual({ status: 401, body: { error: KEY_REFUSED } })
    expect((await call('DELETE', `/v1/api-keys/${made.id}`, as('admin@acme.test'))).body.revokedAt).toBe(gone.body.revokedAt)
    expect((await call('DELETE', '/v1/api-keys/key_nobody', as('admin@acme.test'))).status).toBe(404)

    const audit = (await call('GET', '/v1/audit?limit=200', as('owner@agency.test'))).body as { actor: string; action: string; target: string }[]
    expect(audit.filter((a) => a.target === made.id).map((a) => [a.action, a.actor]).sort()).toEqual([['api_key.created', 'owner@agency.test'], ['api_key.revoked', 'admin@acme.test']])
    expect(JSON.stringify(audit)).not.toContain(made.key.split('.')[2])
  })

  it('the shared API key may make a key in the owner role, and not in the least role it has by default', async () => {
    expect((await call('POST', '/v1/api-keys', bearer(SVC, { 'x-tenant-id': T }), { name: 'x', scopes: ['chat'] })).status).toBe(403)
    const made = await call('POST', '/v1/api-keys', bearer(SVC, { 'x-tenant-id': T, 'x-role': 'agency-owner', 'x-actor': 'deploy script' }), { name: 'From a script', scopes: ['chat'] })
    expect(made.status).toBe(201)
    expect(made.body.createdBy).toBe('deploy script')
  })
})
