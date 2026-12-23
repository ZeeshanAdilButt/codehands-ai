import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeFetch } from '../../../tests/connectors-helpers.ts'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, type ConsoleContext } from '../src/index.ts'

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const fakeCli = join(repoRoot, 'packages', 'ai-providers', 'test', 'fake-cli.mjs')
const PASS = 'a long test passphrase'
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let rec: string
const tokens: Record<string, string> = {}
const net = fakeFetch((r) => (r.url.includes('hubapi') ? (r.headers.authorization === 'Bearer pat-na1-secret-token' ? { json: { results: [] } } : { status: 401, json: { message: 'bad token' } }) : r.url.includes('slack.com') ? { json: { ok: false, error: 'invalid_auth' } } : r.url.includes('graph.facebook.com') ? { json: { id: '1' } } : undefined))

const REPLY = JSON.stringify({ say: 'I understood the process.', spec_patch: { trigger: { kind: 'email', description: 'A customer writes in' } }, checklist: { trigger: { status: 'known', note: 'email' } }, questions: [{ topic: 'systems', text: 'Which helpdesk do you use?' }], ready: false })

const call = async (who: string, method: string, path: string, body?: unknown, tenant = 'acme-support') => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', ...(tokens[who] ? { authorization: `Bearer ${tokens[who]}` } : {}), 'x-tenant-id': tenant }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'cf-'))
  rec = join(scratch, 'claude.jsonl')
  c = await createConsoleContext({
    repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, connectorFetch: net.fetch,
    env: { PATH: process.env.PATH, FAKE_MODE: 'claude', FAKE_RECORD: rec, FAKE_ANSWER: REPLY, FAKE_API_KEY_SOURCE: 'ANTHROPIC_API_KEY' },
    claude: { command: process.execPath, prefixArgs: [fakeCli] },
    codex: { command: 'definitely-not-installed-xyz' },
  })
  // the stand-in signs in with an API key, which is only used when the owner said so
  c.settings.update({ claudeUseEnvKey: true })
  app = createConsoleApp(c)
  await ensureFirstOwner(c, { email: 'owner@test.local', password: PASS })
  const acc = c.p.accounts
  await acc.createWorkspace({ id: 'acme-support', name: 'Acme Support' }, 'test')
  await acc.createUser({ email: 'builder@test.local', password: PASS, role: 'agency-builder' })
  await acc.createUser({ email: 'client@test.local', password: PASS, role: 'client-admin', tenantId: 'acme-support' })
  for (const [k, e] of Object.entries({ owner: 'owner@test.local', builder: 'builder@test.local', client: 'client@test.local' })) tokens[k] = (await acc.login(e, PASS)).token
}, 60000)
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true })
})

const lines = () => readFileSync(rec, 'utf8').trim().split(String.fromCharCode(10)).map((l) => JSON.parse(l))

describe('Ask AI with a CLI: one session per interview, progress, login', () => {
  it('shows which login the Claude Code CLI uses and who is billed', async () => {
    const ai = (await call('owner', 'GET', '/api/ai')).body
    const claude = ai.providers.find((p: any) => p.id === 'claude-cli')
    expect(claude.login).toMatchObject({ billing: 'api-key', source: 'ANTHROPIC_API_KEY', summary: 'Billed to your API key, not your subscription.' })
    expect(claude.login.howToSwitch).toMatch(/claude auth login/)
  })

  it('keeps one session per interview and sends only the new message on later turns', async () => {
    const first = await call('owner', 'POST', '/api/interviews', { id: 'iv-test0001', client: 'Acme Support', provider: 'claude-cli', text: 'Customers email us and we answer by hand.', blueprint: 'none' })
    expect(first.status).toBe(200)
    expect(first.body.interview.session).toMatchObject({ provider: 'claude-cli', turns: 1 })
    expect(first.body.interview.lastTurn).toMatchObject({ mode: 'new session' })
    const second = await call('owner', 'POST', '/api/interviews/iv-test0001/turn', { provider: 'claude-cli', text: 'We use Zendesk.' })
    expect(second.status).toBe(200)
    expect(second.body.interview.lastTurn).toMatchObject({ mode: 'continued' })
    expect(second.body.interview.session.id).toBe(first.body.interview.session.id)
    const [a, b] = lines().filter((x) => x.args.includes('stream-json'))
    expect(a.args).toContain('--session-id')
    expect(b.args).toContain('--resume')
    expect(a.stdin).toContain('LIBRARY COMPONENTS')
    expect(b.stdin).toContain('We use Zendesk.')
    expect(b.stdin).not.toContain('LIBRARY COMPONENTS')
    expect(b.stdin.length).toBeLessThan(a.stdin.length / 4)
    // both turns ran in the same folder, which is what lets Claude Code find the session again
    expect(b.cwd).toBe(a.cwd)
  })

  it('reports what the last turn did, and how long it took', async () => {
    const p = (await call('owner', 'GET', '/api/interviews/iv-test0001/progress')).body
    expect(p.busy).toBe(false)
    expect(p.provider).toBe('claude-cli')
    expect(p.events.map((e: any) => e.text).join('|')).toMatch(/Sending the question to Claude Code.*finished/)
    expect(p.elapsedMs).toBeGreaterThan(0)
    expect((await call('owner', 'GET', '/api/interviews/iv-nothing/progress')).body).toMatchObject({ busy: false, events: [] })
  })

  it('removes the session folder with the interview', async () => {
    const dir = join(c.dataDir, 'scratch', 'iv-test0001')
    expect(existsSync(dir)).toBe(true)
    expect((await call('owner', 'DELETE', '/api/interviews/iv-test0001')).status).toBe(200)
    expect(existsSync(dir)).toBe(false)
  })

  it('a client user cannot use any of it', async () => {
    expect((await call('client', 'GET', '/api/interviews/iv-x/progress')).status).toBe(403)
  })
})

void writeFileSync

describe('first sign-in, change password and reset password, end to end', () => {
  let c2: ConsoleContext
  let app2: ReturnType<typeof createConsoleApp>
  let generated: { email: string; password: string }
  const req = async (method: string, path: string, body?: unknown, token?: string) => {
    const res = await app2.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': 'demo-shop', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }
  const login = async (email: string, password: string) => req('POST', '/v1/auth/login', { email, password })
  const firstFile = () => join(c2.dataDir, 'first-login.txt')

  beforeAll(async () => {
    c2 = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data2'), clientsDir: join(scratch, 'clients2'), memory: true, env: { PATH: process.env.PATH } })
    app2 = createConsoleApp(c2)
    const o = await ensureFirstOwner(c2)
    generated = { email: o.email, password: o.password! }
  }, 60000)
  afterAll(async () => {
    await c2.close()
  })

  it('a generated first password is saved outside git and the console asks the owner to change it', async () => {
    expect(generated.password.length).toBeGreaterThanOrEqual(12)
    expect(readFileSync(firstFile(), 'utf8')).toBe(`${generated.email}\n${generated.password}\n`)
    const t = (await login(generated.email, generated.password)).body.token
    expect((await req('GET', '/api/about', undefined, t)).body.firstLoginPending).toBe(true)
  })

  it('refuses a weak or wrong password, then changes it and deletes the file', async () => {
    const t = (await login(generated.email, generated.password)).body.token
    expect((await req('POST', '/v1/auth/password', { current: generated.password, next: 'short' }, t)).status).toBe(400)
    expect((await req('POST', '/v1/auth/password', { current: 'not the password', next: 'a brand new passphrase 1' }, t)).status).toBe(401)
    expect(existsSync(firstFile())).toBe(true)
    expect((await req('POST', '/v1/auth/password', { current: generated.password, next: 'a brand new passphrase 1' }, t)).status).toBe(200)
    expect(existsSync(firstFile())).toBe(false)
    expect((await req('GET', '/api/about', undefined, t)).body.firstLoginPending).toBe(false)
    expect((await login(generated.email, generated.password)).status).toBe(401)
    expect((await login(generated.email, 'a brand new passphrase 1')).status).toBe(200)
  })

  it('reset: the link comes from the outbox when there is no mail server, works once, and ends every session', async () => {
    const old = (await login(generated.email, 'a brand new passphrase 1')).body.token
    // the page is asked for with no sign-in at all, and answers the same for an unknown email
    expect((await req('POST', '/v1/auth/password-reset/request', { email: 'nobody@test.local' })).status).toBe(202)
    expect((await req('POST', '/v1/auth/password-reset/request', { email: generated.email })).status).toBe(202)
    const outbox = (await req('GET', '/v1/outbox', undefined, old)).body
    const held = outbox.find((m: any) => m.kind === 'reset' && m.to === generated.email)
    expect(held.link).toContain('/reset-password?token=')
    expect(outbox.some((m: any) => m.to === 'nobody@test.local')).toBe(false)
    const token = new URL(held.link).searchParams.get('token')!
    expect((await req('POST', '/v1/auth/password-reset/confirm', { token, password: 'weak' })).status).toBe(400)
    expect((await req('POST', '/v1/auth/password-reset/confirm', { token, password: 'a reset passphrase 2 ok' })).status).toBe(200)
    expect((await req('POST', '/v1/auth/password-reset/confirm', { token, password: 'another passphrase 3 ok' })).status).toBeGreaterThanOrEqual(400)
    expect((await req('GET', '/v1/auth/me', undefined, old)).status).toBe(401)
    expect((await login(generated.email, 'a brand new passphrase 1')).status).toBe(401)
    expect((await login(generated.email, 'a reset passphrase 2 ok')).status).toBe(200)
  })

  it('a reset also removes the first-login file when the owner never changed the password', async () => {
    const { saveFirstLogin } = await import('../src/index.ts')
    saveFirstLogin(c2.dataDir, generated.email, 'a reset passphrase 2 ok')
    const t = (await login(generated.email, 'a reset passphrase 2 ok')).body.token
    expect((await req('GET', '/api/about', undefined, t)).body.firstLoginPending).toBe(true)
    expect((await req('POST', '/v1/auth/password', { current: 'a reset passphrase 2 ok', next: 'yet another passphrase 4' }, t)).status).toBe(200)
    expect(existsSync(firstFile())).toBe(false)
  })
})

describe('invitations from the console', () => {
  let link = ''
  it('the owner invites by email with a role; with no mail server the link is returned and held in the outbox', async () => {
    expect((await call('owner', 'GET', '/v1/auth/status')).body.mailConfigured).toBe(false)
    const r = await call('owner', 'POST', '/v1/invitations', { email: 'new.staff@test.local', role: 'client-staff', workspace: 'acme-support' })
    expect(r.status).toBe(201)
    expect(r.body.emailed).toBe(false)
    link = r.body.link
    expect(link).toContain('/accept-invite?token=')
    const pending = (await call('owner', 'GET', '/v1/invitations')).body
    expect(pending.find((i: any) => i.email === 'new.staff@test.local')).toMatchObject({ role: 'client-staff', tenantId: 'acme-support' })
    const held = (await call('owner', 'GET', '/v1/outbox')).body.find((m: any) => m.kind === 'invitation' && m.to === 'new.staff@test.local')
    expect(held.link).toBe(link)
  })
  it('a client admin invites into their own workspace only, and only client roles', async () => {
    const ok = await call('client', 'POST', '/v1/invitations', { email: 'colleague@test.local', role: 'client-admin', workspace: 'acme-support' })
    expect(ok.status).toBe(201)
    expect((await call('client', 'POST', '/v1/invitations', { email: 'x@test.local', role: 'agency-builder' })).status).toBe(403)
    expect((await call('client', 'POST', '/v1/invitations', { email: 'x@test.local', role: 'client-staff', workspace: 'demo-shop' })).status).toBe(403)
    expect((await call('client', 'GET', '/v1/outbox')).status).toBe(403)
    const members = (await call('client', 'GET', '/v1/members')).body
    expect(members.every((m: any) => m.tenantId === 'acme-support')).toBe(true)
  })
  it('revoking stops the link; accepting uses it once', async () => {
    const pending = (await call('owner', 'GET', '/v1/invitations')).body.find((i: any) => i.email === 'colleague@test.local')
    expect((await call('client', 'DELETE', `/v1/invitations/${pending.id}`)).status).toBe(200)
    expect((await call('owner', 'GET', '/v1/invitations')).body.some((i: any) => i.email === 'colleague@test.local')).toBe(false)
    const token = new URL(link).searchParams.get('token')!
    expect((await call('', 'GET', `/v1/auth/invitations/${token}`)).body).toMatchObject({ email: 'new.staff@test.local', role: 'client-staff', workspaceName: 'Acme Support' })
    expect((await call('', 'POST', `/v1/auth/invitations/${token}/accept`, { name: 'New Staff', password: 'a long invite passphrase' })).status).toBe(201)
    expect((await call('', 'GET', `/v1/auth/invitations/${token}`)).status).toBe(404)
    expect((await call('owner', 'GET', '/v1/invitations')).body.some((i: any) => i.email === 'new.staff@test.local')).toBe(false)
  })
})

describe('connections with secrets, through the vault', () => {
  const SECRET = 'pat-na1-secret-token'
  const everything: string[] = []
  const put = async (path: string, body: unknown) => {
    const r = await call('owner', 'PUT', path, body)
    everything.push(JSON.stringify(r.body))
    return r
  }

  it('saves a HubSpot connection with its secret in the vault and answers without the secret', async () => {
    const r = await put('/api/connections/crm', { env: 'live', kind: 'hubspot', values: {}, secret: { token: SECRET }, readOnly: true })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ ok: true, secretRef: 'ws/acme-support/crm/live', secretStored: true })
    const list = await call('owner', 'GET', '/v1/connections')
    everything.push(JSON.stringify(list.body))
    expect(list.body.find((x: any) => x.name === 'crm')).toMatchObject({ kind: 'hubspot', readOnly: true, secretRef: 'ws/acme-support/crm/live', secretSet: true })
    expect(await c.vault.get('ws/acme-support/crm/live')).toBe(SECRET)
    const onDisk = readFileSync(join(c.dataDir, 'vault.enc.json'), 'utf8')
    expect(onDisk).not.toContain(SECRET)
  })

  it('Test makes one read-only call with the stored secret, and says plainly when the system refuses', async () => {
    net.seen.length = 0
    const ok = await call('owner', 'POST', '/v1/connections/crm/test', { env: 'live' })
    everything.push(JSON.stringify(ok.body))
    expect(ok.body).toMatchObject({ ok: true })
    expect(net.seen).toHaveLength(1)
    expect(net.seen[0]).toMatchObject({ method: 'GET' })
    expect(net.seen[0].url).toContain('/crm/v3/objects/contacts?limit=1')
    expect(net.seen[0].headers.authorization).toBe(`Bearer ${SECRET}`)
    // replace the secret with a wrong one: the stand-in system answers 401
    await put('/api/connections/crm/secret', { env: 'live', secret: { token: 'wrong-token' } })
    const bad = await call('owner', 'POST', '/v1/connections/crm/test', { env: 'live' })
    expect(bad.body).toMatchObject({ ok: false, detail: 'The system answered 401.' })
    expect(net.seen.every((r) => r.method === 'GET')).toBe(true)
  })

  it('Slack and WhatsApp work as kinds; a Slack "no" inside a 200 is reported', async () => {
    expect((await put('/api/connections/chat', { kind: 'slack', values: {}, secret: { token: 'xoxb-test' } })).status).toBe(200)
    expect((await call('owner', 'POST', '/v1/connections/chat/test', { env: 'live' })).body).toMatchObject({ ok: false, detail: 'Slack said: invalid_auth.' })
    expect((await put('/api/connections/wa', { kind: 'whatsapp', values: { phoneNumberId: '555' }, secret: { token: 'meta-token' } })).status).toBe(200)
    net.seen.length = 0
    expect((await call('owner', 'POST', '/v1/connections/wa/test', { env: 'live' })).body.ok).toBe(true)
    expect(net.seen[0].url).toBe('https://graph.facebook.com/v21.0/555')
  })

  it('refuses a form with a missing setting or a missing secret part, in words', async () => {
    expect((await put('/api/connections/erp', { kind: 'odoo', values: {}, secret: { apiKey: 'k' } })).body.error).toBe('Fill in: Odoo address.')
    expect((await put('/api/connections/mail', { kind: 'gmail', values: {}, secret: { clientId: 'x' } })).body.error).toBe('The secret needs: Google client secret, Refresh token.')
    expect((await put('/api/connections/Bad Name', { kind: 'hubspot', values: {} })).status).toBe(400)
    expect((await put('/api/connections/x', { kind: 'nonsense', values: {} })).status).toBe(400)
  })

  it('a connection saved without a secret says the secret is not set; settings can be saved again without retyping it', async () => {
    await put('/api/connections/ledger', { kind: 'sql-postgres', values: {}, readOnly: true })
    const row = (await call('owner', 'GET', '/v1/connections')).body.find((x: any) => x.name === 'ledger')
    expect(row.secretSet).toBe(false)
    await put('/api/connections/ledger/secret', { env: 'live', secret: { connectionString: 'postgres://u:p@localhost/db' } })
    await put('/api/connections/ledger', { kind: 'sql-postgres', values: {}, readOnly: true })
    expect((await call('owner', 'GET', '/v1/connections')).body.find((x: any) => x.name === 'ledger').secretSet).toBe(true)
  })

  it('removes a stored secret', async () => {
    expect((await call('owner', 'DELETE', '/api/connections/ledger/secret?env=live')).body).toMatchObject({ removed: true })
    expect((await call('owner', 'GET', '/v1/connections')).body.find((x: any) => x.name === 'ledger').secretSet).toBe(false)
    expect((await call('owner', 'GET', '/api/vault')).body).toMatchObject({ ok: true })
  })

  it('no answer ever contained a secret, and only the agency may do any of it', async () => {
    for (const secret of [SECRET, 'wrong-token', 'xoxb-test', 'meta-token', 'postgres://u:p@localhost/db']) expect(everything.join(''), secret).not.toContain(secret)
    expect((await call('client', 'PUT', '/api/connections/crm', { kind: 'hubspot', values: {}, secret: { token: 'x' } })).status).toBe(403)
    expect((await call('client', 'GET', '/api/vault')).status).toBe(403)
    expect((await call('builder', 'PUT', '/api/connections/b1', { kind: 'hubspot', values: {}, secret: { token: 'x' } })).status).toBe(200)
  })
})
