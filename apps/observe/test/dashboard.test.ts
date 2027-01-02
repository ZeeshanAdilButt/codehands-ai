import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../scripts/sqlite.ts'
import { createApp, type Env } from '../src/app.ts'

const NOW = Date.parse('2027-01-02T12:00:00Z')
const TEAM = 'codehands.example.test'
const AUD = 'our-app'
const b64 = (v: string | ArrayBuffer) => Buffer.from(v as string).toString('base64url')
const rsa = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }

const pair = await crypto.subtle.generateKey(rsa, true, ['sign', 'verify']) as CryptoKeyPair
const other = await crypto.subtle.generateKey(rsa, true, ['sign', 'verify']) as CryptoKeyPair
const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k1' }
const app = createApp({ now: () => NOW, fetch: async () => Response.json({ keys: [jwk] }) })

async function token(claims: object = {}, signer = pair.privateKey, alg = 'RS256') {
  const text = `${b64(JSON.stringify({ alg, kid: 'k1' }))}.${b64(JSON.stringify({ iss: `https://${TEAM}`, aud: [AUD], exp: NOW / 1000 + 60, email: 'a@example.test', ...claims }))}`
  return `${text}.${b64(await crypto.subtle.sign(rsa, signer, new TextEncoder().encode(text)))}`
}

let db: ReturnType<typeof openDatabase>
let env: Env
beforeEach(() => { db = openDatabase(); env = { DB: db, ACCESS_TEAM: TEAM, ACCESS_AUD: AUD } })
afterEach(() => db.close())
const me = (t?: string, e = env, host = 'observe.example.test') => app.request(`https://${host}/api/me`, { headers: t ? { 'cf-access-jwt-assertion': t } : {} }, e)

describe('who sees the dashboard', () => {
  it('a person with a good token does', async () => {
    const res = await me(await token())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ user: 'a@example.test', projects: [] })
  })
  it.each([
    ['no token', async () => undefined],
    ['a token signed by somebody else', () => token({}, other.privateKey)],
    ['a token of another application', () => token({ aud: ['another'] })],
    ['a token of another team', () => token({ iss: 'https://evil.example.test' })],
    ['an old token', () => token({ exp: NOW / 1000 - 1 })],
    ['another way of signing', () => token({}, pair.privateKey, 'none')],
    ['nonsense', async () => 'a.b.c'],
  ])('%s does not', async (_, make) => expect((await me(await make())).status).toBe(401))
  it('nobody does before sign-in is set up', async () => expect((await me(await token(), { DB: db })).status).toBe(503))
  it('the name for this computer works on this computer only', async () => {
    const local = { DB: db, LOCAL_USER: 'me' }
    expect((await me(undefined, local, 'observe.example.test')).status).toBe(503)
    expect((await me(undefined, local, '127.0.0.1')).status).toBe(200)
  })
})

describe('changing things', () => {
  const here = 'https://observe.example.test'
  const send = async (method: string, path: string, body?: unknown, origin = here) =>
    app.request(here + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'cf-access-jwt-assertion': await token(), origin } }, env)

  it('another website cannot', async () => expect((await send('POST', '/api/projects', { name: 'x' }, 'https://evil.example.test')).status).toBe(403))

  it('import, read and flag a run', async () => {
    const p = await (await send('POST', '/api/projects', { name: 'Intro lee' })).json()
    const at = `/api/projects/${p.id}`
    const span = { id: 's', traceId: 't 1/2', name: 'Run', startedAt: '2027-01-02T11:00:00Z', endedAt: '2027-01-02T11:00:01Z' }
    expect(await (await send('POST', `${at}/import`, { spans: [span] })).json()).toEqual({ received: 1 })
    const one = `${at}/traces/${encodeURIComponent('t 1/2')}`
    expect(await (await send('GET', one)).json()).toMatchObject({ name: 'Run', latencyMs: 1000 })
    expect((await send('PUT', `${one}/flag`, { flagged: true })).status).toBe(200)
    expect((await (await send('GET', `${at}/traces?flagged=1`)).json()).traces).toMatchObject([{ flaggedBy: 'a@example.test' }])
  })

  it('a wrong span is refused with its place, and nothing of that request is kept', async () => {
    const p = await (await send('POST', '/api/projects', { name: 'x' })).json()
    const good = { id: 's', traceId: 't', name: 'Run', startedAt: NOW }
    const res = await send('POST', `/api/projects/${p.id}/import`, { spans: [good, { ...good, startedAt: 'yesterday' }] })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/^spans\.1\.startedAt: /)
    expect((await (await send('GET', `/api/projects/${p.id}/traces`)).json()).traces).toEqual([])
  })

  it('the sample project takes no imports and no keys', async () => {
    await send('POST', '/api/sample')
    expect((await send('POST', '/api/projects/sample/import', { spans: [] })).status).toBe(400)
    expect((await send('POST', '/api/projects/sample/keys', { name: 'k', scopes: ['write'] })).status).toBe(400)
  })
  it('an unknown project is 404', async () => expect((await send('GET', '/api/projects/none/stats')).status).toBe(404))
})
