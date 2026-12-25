import { describe, it, expect } from 'vitest'
import { join } from 'node:path'
import {
  AnthropicProvider, EnvVault, FakeHttp, FakeProvider, FetchHttp, LocalFolderDocuments, ModelGateway, OpenAICompatProvider, createPgliteDatabase, migrate, tryJson,
} from '@ap/adapters'
import type { DatabaseRoot } from '@ap/ports'
import { checkLayers } from '../tools/check-layers.ts'
import { fileURLToPath } from 'node:url'
import { removeDir, tempDir } from './tmp.ts'

const stubFetch = (status: number, body: unknown, seen: { url?: string; init?: any } = {}) => async (url: string, init: any) => {
  seen.url = url
  seen.init = init
  return { status, headers: { forEach: (cb: (v: string, k: string) => void) => cb('application/json', 'content-type') }, text: async () => JSON.stringify(body) }
}

describe('model gateway and providers (no real network)', () => {
  it('picks the provider by model name, fills in cost, and falls back when a model fails', async () => {
    const bad = new FakeProvider(() => { throw new Error('overloaded') }, 'fake-bad')
    const good = new FakeProvider(() => ({ ok: true }), 'fake-good')
    const gw = new ModelGateway([bad, good], async (m) => (m === 'fake-bad' ? { inputPerMTok: 1, outputPerMTok: 1, fallback: 'fake-good' } : { inputPerMTok: 1000, outputPerMTok: 2000 }))
    const r = await gw.generate({ model: 'fake-bad', prompt: 'x'.repeat(400) })
    expect(r.model).toBe('fake-good')
    expect(r.json).toEqual({ ok: true })
    expect(r.costUsd).toBeGreaterThan(0)
    expect(bad.calls).toHaveLength(1)
    await expect(gw.generate({ model: 'nothing', prompt: 'x' })).rejects.toThrow(/no provider/)
  })

  it('skips a switched-off model and times out a slow one', async () => {
    const slow = new FakeProvider(() => new Promise((r) => setTimeout(() => r('late'), 200)), 'fake-slow')
    const fast = new FakeProvider(() => 'fast', 'fake-fast')
    const gw = new ModelGateway([slow, fast], async (m) => (m === 'fake-slow' ? { inputPerMTok: 0, outputPerMTok: 0, fallback: 'fake-fast' } : m === 'fake-off' ? { inputPerMTok: 0, outputPerMTok: 0, enabled: false, fallback: 'fake-fast' } : undefined), { timeoutMs: 20 })
    expect((await gw.generate({ model: 'fake-slow', prompt: 'x' })).text).toBe('fast')
    expect((await gw.generate({ model: 'fake-off', prompt: 'x' })).text).toBe('fast')
  })

  it('builds the Anthropic request and reads its answer (stub fetch only)', async () => {
    const seen: any = {}
    const prov = new AnthropicProvider({ apiKey: async () => 'k', fetch: stubFetch(200, { content: [{ type: 'text', text: '{"a":1}' }], usage: { input_tokens: 10, output_tokens: 5 } }, seen) as any })
    const r = await prov.generate({ model: 'claude-x', prompt: 'hi', system: 'sys', schema: { type: 'object' } })
    expect(seen.url).toBe('https://api.anthropic.com/v1/messages')
    expect(seen.init.headers['x-api-key']).toBe('k')
    expect(JSON.parse(seen.init.body).messages[0].content).toContain('JSON schema')
    expect(r).toMatchObject({ json: { a: 1 }, tokensIn: 10, tokensOut: 5, provider: 'anthropic' })
    await expect(new AnthropicProvider({ apiKey: async () => undefined }).generate({ model: 'claude-x', prompt: 'x' })).rejects.toThrow(/no API key/)
    await expect(new AnthropicProvider({ apiKey: async () => 'k', fetch: stubFetch(500, { error: 'x' }) as any }).generate({ model: 'claude-x', prompt: 'x' })).rejects.toThrow(/anthropic 500/)
  })

  it('builds an OpenAI-compatible request (stub fetch only)', async () => {
    const seen: any = {}
    const prov = new OpenAICompatProvider({ baseUrl: 'http://localhost:1234/v1/', apiKey: async () => undefined, models: (m) => m.startsWith('local'), fetch: stubFetch(200, { choices: [{ message: { content: 'yo' } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }, seen) as any })
    expect(prov.supports('local-7b')).toBe(true)
    const r = await prov.generate({ model: 'local-7b', prompt: 'hi' })
    expect(seen.url).toBe('http://localhost:1234/v1/chat/completions')
    expect(seen.init.headers.authorization).toBeUndefined()
    expect(r).toMatchObject({ text: 'yo', tokensIn: 3, tokensOut: 2 })
  })

  it('enforces native structured outputs on Anthropic (tool_use) and OpenAI (json_schema + seed)', async () => {
    const aSeen: any = {}
    const anthropic = new AnthropicProvider({
      apiKey: async () => 'k',
      fetch: stubFetch(200, { content: [{ type: 'tool_use', name: 'structured_output', input: { label: 'order' } }], usage: { input_tokens: 12, output_tokens: 4 } }, aSeen) as any,
    })
    const schema = { type: 'object', properties: { label: { type: 'string', enum: ['order', 'other'] } }, required: ['label'] }
    const ar = await anthropic.generate({ model: 'claude-haiku-4-5', prompt: 'classify', schema })
    const aBody = JSON.parse(aSeen.init.body)
    expect(aBody.temperature).toBe(0)
    expect(aBody.tool_choice).toEqual({ type: 'tool', name: 'structured_output' })
    expect(aBody.tools[0].input_schema).toEqual(schema)
    expect(ar.json).toEqual({ label: 'order' })

    const oSeen: any = {}
    const openai = new OpenAICompatProvider({
      name: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: async () => 'ok',
      models: (m) => m.startsWith('gpt'),
      fetch: stubFetch(200, { choices: [{ message: { content: '{"label":"order"}' } }], usage: { prompt_tokens: 8, completion_tokens: 3 } }, oSeen) as any,
    })
    const or = await openai.generate({ model: 'gpt-4o-mini', prompt: 'classify', schema, seed: 42 })
    const oBody = JSON.parse(oSeen.init.body)
    expect(oBody.temperature).toBe(0)
    expect(oBody.seed).toBe(42)
    expect(oBody.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'structured_output', strict: true, schema: { ...schema, additionalProperties: false } },
    })
    expect(or.json).toEqual({ label: 'order' })
  })

  it('pulls JSON out of fenced or chatty answers', () => {
    expect(tryJson('```json\n{"a":1}\n```')).toEqual({ a: 1 })
    expect(tryJson('Sure! {"a":2} hope that helps')).toEqual({ a: 2 })
    expect(tryJson('no json here')).toBeUndefined()
  })

  it('executes fallback policy with capability checks', async () => {
    const textOnly = new FakeProvider(() => 'text-only', 'fake-text')
    const vision = new FakeProvider(() => 'vision-ok', 'fake-vision')
    const gw = new ModelGateway([textOnly, vision], async (m) =>
      m === 'fake-text'
        ? { inputPerMTok: 1, outputPerMTok: 1, capabilities: ['json'] }
        : { inputPerMTok: 2, outputPerMTok: 2, capabilities: ['json', 'vision'] },
    )
    const r = await gw.generate({
      model: 'fake-text',
      prompt: 'describe image',
      capabilities: ['vision'],
      policy: { strategy: 'fallback', models: ['fake-text', 'fake-vision'] },
    })
    expect(r.model).toBe('fake-vision')
    expect(r.strategy).toBe('fallback')
    expect(r.triedModels).toEqual(['fake-text', 'fake-vision'])
    expect(r.fallbackReason).toContain('lacks capabilities: vision')
    expect(textOnly.calls).toHaveLength(0)
  })

  it('routes by prompt length and customer, and cascades by attempt', async () => {
    const fast = new FakeProvider(() => 'fast-ok', 'fake-fast')
    const long = new FakeProvider(() => 'long-ok', 'fake-long')
    const gw = new ModelGateway([fast, long])

    const shortRes = await gw.generate({
      model: 'fake-fast',
      prompt: 'hi',
      policy: {
        strategy: 'route',
        rules: [{ when: { promptCharsGt: 10 }, model: 'fake-long' }],
        default: 'fake-fast',
      },
    })
    expect(shortRes.model).toBe('fake-fast')
    expect(shortRes.strategy).toBe('route')

    const longRes = await gw.generate({
      model: 'fake-fast',
      prompt: 'x'.repeat(20),
      policy: {
        strategy: 'route',
        rules: [{ when: { promptCharsGt: 10 }, model: 'fake-long' }],
        default: 'fake-fast',
      },
    })
    expect(longRes.model).toBe('fake-long')

    const cascade1 = await gw.generate({
      model: 'fake-fast',
      prompt: 'try 1',
      meta: { attempt: 1 },
      policy: { strategy: 'cascade', tiers: [{ model: 'fake-fast', maxTries: 1 }, { model: 'fake-long', maxTries: 1 }] },
    })
    const cascade2 = await gw.generate({
      model: 'fake-fast',
      prompt: 'try 2',
      meta: { attempt: 2 },
      policy: { strategy: 'cascade', tiers: [{ model: 'fake-fast', maxTries: 1 }, { model: 'fake-long', maxTries: 1 }] },
    })
    expect(cascade1.model).toBe('fake-fast')
    expect(cascade2.model).toBe('fake-long')
    expect(cascade2.strategy).toBe('cascade')
  })

  it('opens circuit breaker on repeated 429/transient errors and recovers after cooldown', async () => {
    let now = 1000
    let failPrimary = true
    const primary = new FakeProvider(() => {
      if (failPrimary) throw new Error('429 rate limit exceeded')
      return 'primary-recovered'
    }, 'fake-p')
    const backup = new FakeProvider(() => 'backup-ok', 'fake-b')
    const gw = new ModelGateway([primary, backup], undefined, { failureThreshold: 2, cooldownMs: 5000, now: () => now })

    const policy = { strategy: 'fallback' as const, models: ['fake-p', 'fake-b'] }
    // 2 failures trip the breaker for tenant-a
    expect((await gw.generate({ model: 'fake-p', prompt: '1', meta: { tenantId: 'tenant-a' }, policy })).model).toBe('fake-b')
    expect((await gw.generate({ model: 'fake-p', prompt: '2', meta: { tenantId: 'tenant-a' }, policy })).model).toBe('fake-b')
    expect(primary.calls).toHaveLength(2)

    // 3rd call for tenant-a skips primary immediately without invoking it
    const r3 = await gw.generate({ model: 'fake-p', prompt: '3', meta: { tenantId: 'tenant-a' }, policy })
    expect(r3.model).toBe('fake-b')
    expect(r3.fallbackReason).toContain('circuit open')
    expect(primary.calls).toHaveLength(2)

    // tenant-b is isolated from tenant-a's circuit breaker
    failPrimary = false
    const rb = await gw.generate({ model: 'fake-p', prompt: 'b1', meta: { tenantId: 'tenant-b' }, policy })
    expect(rb.model).toBe('fake-p')
    expect(rb.text).toBe('primary-recovered')
    failPrimary = true

    // Advance past cooldown and recover for tenant-a
    now += 6000
    failPrimary = false
    const r4 = await gw.generate({ model: 'fake-p', prompt: '4', meta: { tenantId: 'tenant-a' }, policy })
    expect(r4.model).toBe('fake-p')
    expect(r4.text).toBe('primary-recovered')
  })

  it('executes consensus strategy with majority voting, unanimous mode, and judge tie-breaker', async () => {
    const m1 = new FakeProvider(() => ({ answer: 'A' }), 'fake-m1')
    const m2 = new FakeProvider(() => ({ answer: 'A' }), 'fake-m2')
    const m3 = new FakeProvider(() => ({ answer: 'B' }), 'fake-m3')
    const judge = new FakeProvider(() => ({ winner: 2 }), 'fake-judge')
    const gw = new ModelGateway([m1, m2, m3, judge], async () => ({ inputPerMTok: 1000, outputPerMTok: 1000 }))

    const maj = await gw.generate({
      model: 'fake-m1',
      prompt: 'pick one',
      policy: { strategy: 'consensus', models: ['fake-m1', 'fake-m2', 'fake-m3'], mode: 'majority' },
    })
    expect(maj.json).toEqual({ answer: 'A' })
    expect(maj.strategy).toBe('consensus')
    expect(maj.triedModels).toEqual(['fake-m1', 'fake-m2', 'fake-m3'])
    expect(maj.costUsd).toBeGreaterThan(0)

    await expect(
      gw.generate({
        model: 'fake-m1',
        prompt: 'pick one',
        policy: { strategy: 'consensus', models: ['fake-m1', 'fake-m3'], mode: 'unanimous' },
      }),
    ).rejects.toThrow(/unanimous/)

    const judged = await gw.generate({
      model: 'fake-m1',
      prompt: 'pick one',
      policy: { strategy: 'consensus', models: ['fake-m1', 'fake-m2', 'fake-m3'], judge: 'fake-judge', mode: 'majority' },
    })
    expect(judged.json).toEqual({ answer: 'B' })
    expect(judged.triedModels).toEqual(['fake-m1', 'fake-m2', 'fake-m3', 'fake-judge'])
  })

  it('votes on the fields a step names, so answers that only word their reason differently agree', async () => {
    const say = (name: string, label: string, reason: string) => new FakeProvider(() => ({ label, reason }), name)
    const gw = new ModelGateway([say('fake-v1', 'order', 'It lists products'), say('fake-v2', 'order', 'There is a PO number'), say('fake-v3', 'inquiry', 'It asks a question')], async () => ({ inputPerMTok: 0, outputPerMTok: 0 }))
    const req = { model: 'fake-v1', prompt: 'which kind', policy: { strategy: 'consensus' as const, models: ['fake-v1', 'fake-v2', 'fake-v3'], mode: 'majority' as const } }
    await expect(gw.generate(req)).rejects.toThrow(/no majority/)
    expect((await gw.generate({ ...req, voteOn: ['label'] })).json).toMatchObject({ label: 'order' })
  })
})

describe('http, storage, vault', () => {
  it('FetchHttp sends the idempotency key and parses JSON (stub fetch only)', async () => {
    const seen: any = {}
    const http = new FetchHttp({ baseUrl: 'https://erp.example', headers: { authorization: 'Bearer t' }, fetch: stubFetch(201, { id: 'SO-1' }, seen) as any })
    const r = await http.request({ method: 'POST', url: '/orders', body: { a: 1 }, idempotencyKey: 'k1' })
    expect(seen.url).toBe('https://erp.example/orders')
    expect(seen.init.headers['idempotency-key']).toBe('k1')
    expect(r).toMatchObject({ status: 201, body: { id: 'SO-1' } })
  })

  it('FetchHttp keeps the connection headers to the origin of the base address, protocol and port included', async () => {
    const seen: any = {}
    const http = new FetchHttp({ baseUrl: 'https://erp.example', headers: { authorization: 'Bearer t' }, fetch: stubFetch(200, {}, seen) as any })
    for (const url of ['http://erp.example/next', 'https://erp.example:8443/next']) {
      await http.request({ method: 'GET', url })
      expect(seen.init.headers.authorization, url).toBeUndefined()
    }
    await http.request({ method: 'GET', url: 'https://ERP.example:443/next' })
    expect(seen.init.headers.authorization).toBe('Bearer t')
  })

  it('FakeHttp matches routes and records requests', async () => {
    const h = new FakeHttp().on('GET', '/a/b', () => ({ status: 200, headers: {}, body: 'ok' }))
    expect((await h.request({ method: 'GET', url: 'https://x.test/a/b' })).body).toBe('ok')
    expect((await h.request({ method: 'GET', url: '/nope' })).status).toBe(404)
    expect(h.requests).toHaveLength(2)
  })

  it('stores files in a local folder, lists them, and refuses paths that escape', async () => {
    const dir = tempDir('ap-docs-')
    try {
      const d = new LocalFolderDocuments(dir)
      await d.put('t1/run/a.txt', 'hello', { contentType: 'text/plain' })
      await d.put('t1/run/b.bin', new Uint8Array([1, 2, 3]))
      expect(new TextDecoder().decode((await d.get('t1/run/a.txt'))!.data)).toBe('hello')
      expect((await d.get('t1/run/a.txt'))!.contentType).toBe('text/plain')
      expect(await d.list('t1/')).toEqual(['t1/run/a.txt', 't1/run/b.bin'])
      expect(await d.exists('t1/run/zzz')).toBe(false)
      expect(await d.get('t1/missing')).toBeUndefined()
      await expect(d.put('../escape.txt', 'x')).rejects.toThrow(/bad storage key/)
    } finally {
      await removeDir(dir)
    }
  })

  it('reads secrets from environment variables', async () => {
    expect(await new EnvVault({ A: '1' }).get('A')).toBe('1')
    expect(await new EnvVault({}).get('A')).toBeUndefined()
  })
})

describe('postgres adapter', () => {
  // The only test that creates an on-disk database: about 1,100 small files, and it opens the folder twice.
  // On a busy disk (virus scanner, other builds) that takes minutes, so it has its own generous limit.
  // The restart proof in phase0.test.ts does not need a folder: its second process is a new platform on the same database.
  it('persists in a data folder across a close and reopen', { timeout: 300_000 }, async () => {
    const dir = tempDir('ap-pg-')
    const open: DatabaseRoot[] = []
    try {
      const first = await createPgliteDatabase({ dataDir: dir })
      open.push(first)
      await migrate(first)
      await first.query(`insert into tenants (id, name) values ('x','X')`)
      await first.close()
      open.pop()
      const second = await createPgliteDatabase({ dataDir: dir })
      open.push(second)
      expect(await migrate(second)).toEqual([])
      expect(await second.query('select id from tenants')).toEqual([{ id: 'x' }])
    } finally {
      // close anything still open before the folder goes, even when an assertion above failed
      await Promise.all(open.map((d) => d.close().catch(() => {})))
      await removeDir(dir)
    }
  })

  it('rolls a transaction back on error', async () => {
    const db = await createPgliteDatabase()
    await db.exec('create table t (a int)')
    await expect(db.transaction(async (tx) => { await tx.query('insert into t values (1)'); throw new Error('no') })).rejects.toThrow('no')
    expect(await db.query('select * from t')).toEqual([])
    await db.close()
  })
})

describe('layer rule from architecture.md', () => {
  it('components never import adapters or runtime; core imports nothing', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    expect(checkLayers(root)).toEqual([])
  })
})
