import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../scripts/sqlite.ts'
import { createApp, LARGEST_BODY, type Env } from '../src/app.ts'
import { keys, makeKey, revokeKey } from '../src/keys.ts'
import { redactText } from '../src/redact.ts'
import { addProject, getTrace } from '../src/store.ts'

const NOW = Date.parse('2027-01-02T12:00:00Z')
const app = createApp({ now: () => NOW })

let db: ReturnType<typeof openDatabase>
let env: Env

beforeEach(() => {
  db = openDatabase()
  env = { DB: db, LOCAL_USER: 'tester@example.test' }
})

afterEach(() => db.close())

const req = (path: string, init: RequestInit = {}) => app.request(`http://127.0.0.1${path}`, init, env)

const jsonReq = (method: string, path: string, body?: unknown, key?: string) =>
  req(path, {
    method,
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

describe('/v1 API authentication, permissions, and isolation', () => {
  it('creates hashed keys, hides secrets after creation, and enforces auth & revocation', async () => {
    const p = await addProject(db, 'Alpha', NOW)
    const created = await makeKey(db, p.id, 'ingest', ['write', 'read'], 'owner@example.test', NOW)
    expect(created.key).toMatch(/^cho_[0-9a-f]{12}\.[0-9a-f]{64}$/)

    const listed = await keys(db, p.id)
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({ id: created.id, name: 'ingest', scopes: ['write', 'read'] })
    expect(JSON.stringify(listed)).not.toContain(created.key.split('.')[1])

    const row = await db.prepare('SELECT hash FROM api_keys WHERE id = ?').bind(created.id).first<{ hash: string }>()
    expect(row?.hash).toBeTruthy()
    expect(row?.hash).not.toContain(created.key)

    expect((await req('/v1/traces')).status).toBe(401)
    expect((await jsonReq('GET', '/v1/traces', undefined, 'bad-key')).status).toBe(401)
    expect((await jsonReq('GET', '/v1/traces', undefined, 'cho_000000000000.' + 'a'.repeat(64))).status).toBe(401)
    expect((await jsonReq('GET', '/v1/traces', undefined, created.key)).status).toBe(200)

    expect(await revokeKey(db, p.id, created.id, NOW + 1000)).toBe(true)
    expect((await jsonReq('GET', '/v1/traces', undefined, created.key)).status).toBe(401)
  })

  it('enforces write, read, and erase scopes on every endpoint', async () => {
    const p = await addProject(db, 'Scopes', NOW)
    const writeKey = (await makeKey(db, p.id, 'w', ['write'], 'o', NOW)).key
    const readKey = (await makeKey(db, p.id, 'r', ['read'], 'o', NOW)).key
    const eraseKey = (await makeKey(db, p.id, 'e', ['erase'], 'o', NOW)).key

    const span = { id: 's1', traceId: 't1', name: 'Run', startedAt: NOW - 1000, endedAt: NOW - 500, userId: 'u-1' }
    expect((await jsonReq('POST', '/v1/traces', { spans: [span] }, readKey)).status).toBe(403)
    expect((await jsonReq('POST', '/v1/traces', { spans: [span] }, eraseKey)).status).toBe(403)
    expect((await jsonReq('POST', '/v1/traces', { spans: [span] }, writeKey)).status).toBe(200)

    expect((await jsonReq('GET', '/v1/traces', undefined, writeKey)).status).toBe(403)
    expect((await jsonReq('GET', '/v1/traces/t1', undefined, writeKey)).status).toBe(403)
    expect((await jsonReq('GET', '/v1/stats', undefined, writeKey)).status).toBe(403)
    expect((await jsonReq('GET', '/v1/traces', undefined, readKey)).status).toBe(200)
    expect((await jsonReq('GET', '/v1/traces/t1', undefined, readKey)).status).toBe(200)
    expect((await jsonReq('GET', '/v1/stats', undefined, readKey)).status).toBe(200)

    expect((await jsonReq('DELETE', '/v1/users/u-1', undefined, writeKey)).status).toBe(403)
    expect((await jsonReq('DELETE', '/v1/users/u-1', undefined, readKey)).status).toBe(403)
    const del = await jsonReq('DELETE', '/v1/users/u-1', undefined, eraseKey)
    expect(del.status).toBe(200)
    expect(await del.json()).toEqual({ removed: 1 })
  })

  it('isolates traces, stats, and user deletion across projects', async () => {
    const a = await addProject(db, 'Project A', NOW)
    const b = await addProject(db, 'Project B', NOW)
    const keyA = (await makeKey(db, a.id, 'a', ['write', 'read', 'erase'], 'o', NOW)).key
    const keyB = (await makeKey(db, b.id, 'b', ['write', 'read', 'erase'], 'o', NOW)).key

    await jsonReq('POST', '/v1/traces', { spans: [{ id: 's1', traceId: 'shared-trace', name: 'A run', startedAt: NOW - 2000, endedAt: NOW - 1000, userId: 'u1' }] }, keyA)
    await jsonReq('POST', '/v1/traces', { spans: [{ id: 's1', traceId: 'b-only', name: 'B run', startedAt: NOW - 2000, endedAt: NOW - 1000, userId: 'u1' }] }, keyB)

    expect((await jsonReq('GET', '/v1/traces/b-only', undefined, keyA)).status).toBe(404)
    expect((await (await jsonReq('GET', '/v1/traces', undefined, keyA)).json()).traces).toHaveLength(1)
    expect((await (await jsonReq('GET', '/v1/stats', undefined, keyA)).json()).traces).toBe(1)

    expect(await (await jsonReq('DELETE', '/v1/users/u1', undefined, keyA)).json()).toEqual({ removed: 1 })
    expect((await jsonReq('GET', '/v1/traces/b-only', undefined, keyB)).status).toBe(200)
  })
})

describe('/v1 ingestion, validation, redaction, and dashboard integration', () => {
  it('preserves span hierarchy, deduplicates repeated spans, and appears on the dashboard API', async () => {
    const p = await addProject(db, 'Hierarchy', NOW)
    const k = (await makeKey(db, p.id, 'all', ['write', 'read'], 'o', NOW)).key

    const spans = [
      { id: 'root', traceId: 'tr-1', name: 'Agent', kind: 'agent', startedAt: NOW - 5000, endedAt: NOW - 1000 },
      { id: 'child', traceId: 'tr-1', parentId: 'root', name: 'gpt-5', kind: 'model', startedAt: NOW - 4000, endedAt: NOW - 2000, tokensIn: 10, tokensOut: 20, costUsd: 0.05 },
    ]
    expect((await jsonReq('POST', '/v1/traces', { spans }, k)).status).toBe(200)
    // Re-send same batch: cost and steps must not double-count
    expect((await jsonReq('POST', '/v1/traces', { spans }, k)).status).toBe(200)

    const traceRes = await jsonReq('GET', '/v1/traces/tr-1', undefined, k)
    expect(traceRes.status).toBe(200)
    const trace = await traceRes.json()
    expect(trace).toMatchObject({ id: 'tr-1', steps: 2, tokensIn: 10, tokensOut: 20, costUsd: 0.05 })
    expect(trace.spans.map((s: any) => ({ id: s.id, parentId: s.parentId }))).toEqual([
      { id: 'root', parentId: null },
      { id: 'child', parentId: 'root' },
    ])

    // Dashboard /api sees the same trace
    const dash = await req(`/api/projects/${p.id}/traces/tr-1`)
    expect(dash.status).toBe(200)
    expect(await dash.json()).toMatchObject({ id: 'tr-1', steps: 2 })
  })

  it('rejects malformed, self-parented, null-byte, and oversized payloads cleanly', async () => {
    const p = await addProject(db, 'Validation', NOW)
    const k = (await makeKey(db, p.id, 'w', ['write'], 'o', NOW)).key

    const badJson = await req('/v1/traces', {
      method: 'POST',
      headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' },
      body: '{not-json',
    })
    expect(badJson.status).toBe(400)

    expect((await jsonReq('POST', '/v1/traces', { spans: [] }, k)).status).toBe(400)
    expect((await jsonReq('POST', '/v1/traces', { spans: [{ id: 's1', traceId: 't1', parentId: 's1', name: 'loop', startedAt: NOW }] }, k)).status).toBe(400)
    expect((await jsonReq('POST', '/v1/traces', { spans: [{ id: 's\u00001', traceId: 't1', name: 'bad', startedAt: NOW }] }, k)).status).toBe(400)
    expect((await jsonReq('POST', '/v1/traces', { spans: [{ id: 's1', traceId: 't1', name: 'x', startedAt: NOW }], extra: true }, k)).status).toBe(400)

    const huge = await req('/v1/traces', {
      method: 'POST',
      headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' },
      body: 'x'.repeat(LARGEST_BODY + 10),
    })
    expect(huge.status).toBe(413)
  })

  it('redacts PII and secrets before storage while preserving non-sensitive fields', async () => {
    const p = await addProject(db, 'Privacy', NOW)
    const k = (await makeKey(db, p.id, 'all', ['write', 'read'], 'o', NOW)).key

    const payload = {
      spans: [
        {
          id: 's1',
          traceId: 'priv-1',
          name: 'Email alice@example.com',
          startedAt: NOW - 1000,
          endedAt: NOW - 500,
          userId: 'bob@example.com',
          error: 'Failed with Bearer secret-token-123456',
          input: {
            email: 'alice@example.com',
            phone: '415-555-0123',
            mobile: '03001234567',
            api_key: 'sk-proj-secret1234567890abcdef',
            slackToken: 'xoxb-1234567890-abcdef',
            max_token: 4000,
            orderId: '4500012345',
            greeting: 'Hi, I am Sara Khan',
            customer: { name: 'Sara Khan', user_name: 'Sara Khan' },
            tool_name: 'lookup_order',
          },
          output: 'Called +1 415-555-0199 with cho_1234567890ab.' + 'f'.repeat(64),
          metadata: {
            authorization: 'Bearer top-secret-jwt-value',
            sendEmail: true,
          },
        },
      ],
    }

    expect((await jsonReq('POST', '/v1/traces', payload, k)).status).toBe(200)
    const stored = await getTrace(db, p.id, 'priv-1')
    expect(stored).not.toBeNull()
    const span = stored!.spans[0]!
    expect(span.name).toBe('Email [REDACTED_EMAIL]')
    expect(stored!.userId).toBe('[REDACTED_EMAIL]')
    expect(span.error).toBe('Failed with Bearer [REDACTED_TOKEN]')
    expect(span.input).toEqual({
      email: '[REDACTED_EMAIL]',
      phone: '[REDACTED_PHONE]',
      mobile: '[REDACTED_PHONE]',
      api_key: '[REDACTED_SECRET]',
      slackToken: '[REDACTED_KEY]',
      max_token: 4000,
      orderId: '4500012345',
      greeting: 'Hi, I am [REDACTED_NAME]',
      customer: { name: '[REDACTED_NAME]', user_name: '[REDACTED_NAME]' },
      tool_name: 'lookup_order',
    })
    expect(span.output).toBe('Called [REDACTED_PHONE] with [REDACTED_KEY]')
    expect(span.metadata).toEqual({
      authorization: '[REDACTED_SECRET]',
      sendEmail: true,
    })
    expect(redactText('Bearer abcdefgh12345678')).toBe('Bearer [REDACTED_TOKEN]')
  })
})
