import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createPlatform, type Platform } from '../src/index.ts'

const T = 'shop'
let p: Platform
let app: ReturnType<typeof createApp>
let sent: { url: string; authorization: string | null; model: string; input: string[] }[] = []

/** A stand-in for an embedding model: every text is a vector of the ideas in it, so "money back" is close to "refund". */
const IDEAS = [/refund|money back|reimburse/i, /password|sign in|log ?in|locked out/i, /deliver|parcel|ship|arrive/i, /warranty|broken|repair/i]
let answer: unknown
let asked: string[] = []
/** A stand-in for a chat model, which gives what the test tells it to. */
const chat = (b: { model: string; messages: { content: string }[] }) => {
  asked.push(b.messages.map((m) => m.content).join('\n'))
  return Response.json({ model: b.model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(answer) } }], usage: { prompt_tokens: 1000, completion_tokens: 100 } })
}
const embeddings: typeof fetch = async (url, init) => {
  const body = JSON.parse(String(init!.body)) as { model: string; input: string[] }
  if (String(url).endsWith('/chat/completions')) return chat(JSON.parse(String(init!.body)))
  sent.push({ url: String(url), authorization: new Headers(init!.headers).get('authorization'), ...body })
  if (body.model === 'nothing-like-it') return new Response('{"error":"no such model sekret"}', { status: 404 })
  return Response.json({ data: body.input.map((t, index) => ({ index, embedding: [...IDEAS.map((i) => (i.test(t) ? 1 : 0)), 0.1] })), usage: { total_tokens: body.input.join(' ').split(' ').length } })
}

const call = async (method: string, path: string, body?: unknown, role = 'owner') => {
  const res = await app.request(path, { method, headers: { 'x-tenant-id': T, 'x-role': role, authorization: 'Bearer sekret', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const at = '/v1/knowledge/help'

beforeAll(async () => {
  p = await createPlatform({ env: { OPENAI_BASE_URL: 'https://embeddings.test/v1', OPENAI_API_KEY: 'a-test-key' }, modelFetch: embeddings })
  await p.services.admin.ensureTenant(T, 'Shop')
  app = createApp(p, { apiKey: 'sekret' })
  expect((await call('POST', '/v1/knowledge', { title: 'Help', name: 'help' })).status).toBe(201)
  for (const d of [
    { title: 'Refunds', data: 'A refund goes to the payment method you used, within 5 business days.' },
    { title: 'Password', data: 'Use the link on the sign in page to choose a new password.' },
    { filename: 'delivery.md', contentType: 'text/markdown', encoding: 'base64', data: Buffer.from('# Delivery\n\n## Germany\n\nA parcel arrives in 2 days.\n\n## Abroad\n\nA parcel arrives in 6 days.').toString('base64') },
  ]) expect((await call('POST', `${at}/documents`, d)).status).toBe(201)
})
afterAll(() => p.close())

describe('knowledge over HTTP', () => {
  it('finds a passage by its words, says how, and sends nothing to a model', async () => {
    const r = (await call('POST', `${at}/search`, { question: 'parcel abroad' })).body
    expect(r.found).toBe(true)
    expect(r.passages[0]).toMatchObject({ document: 'delivery', title: 'Delivery', text: expect.stringContaining('6 days'), by: { keyword: { rank: 1 } } })
    expect(sent).toEqual([])
  })

  it('says that nothing fits instead of giving the nearest text', async () => {
    expect((await call('POST', `${at}/search`, { question: 'opening hours on Sunday' })).body).toMatchObject({ found: false, passages: [] })
  })

  it('finds by meaning once a model is chosen and the passages have vectors', async () => {
    const other = { question: 'I want my money back' }
    expect((await call('POST', `${at}/search`, other)).body.found).toBe(false)
    const saved = (await call('PATCH', at, { settings: { embedding: { provider: 'openai', model: 'text-embedding-3-small' }, search: { methods: ['keyword', 'meaning'] } } })).body
    expect(saved.withoutVector).toBe(saved.passages)
    expect((await call('POST', `${at}/vectors`)).body).toMatchObject({ done: saved.passages, left: 0 })
    expect(sent[0]).toMatchObject({ url: 'https://embeddings.test/v1/embeddings', authorization: 'Bearer a-test-key', model: 'text-embedding-3-small' })
    const r = (await call('POST', `${at}/search`, other)).body
    expect(r.passages[0]).toMatchObject({ document: 'refunds', by: { meaning: { rank: 1 } } })
    expect((await call('GET', at)).body).toMatchObject({ withoutVector: 0, embeddings: { ready: { openai: true } } })
  })

  it('compares the ways to search on questions with a known answer', async () => {
    await call('POST', `${at}/questions`, { question: 'I want my money back', documents: ['refunds'] })
    await call('POST', `${at}/questions`, { question: 'new password', documents: ['password'] })
    const r = (await call('POST', `${at}/compare`)).body
    const right = (m: string) => r.ways.find((w: any) => w.methods.join() === m && w.current !== undefined && w.chunk.by === 'headings')?.right
    expect(right('keyword')).toBe(1)
    expect(Math.max(...r.ways.map((w: any) => w.right))).toBe(2)
  })

  it('keeps the words of a failing provider to itself, and still answers by words', async () => {
    await call('PATCH', at, { settings: { embedding: { provider: 'openai', model: 'nothing-like-it' } } })
    const v = await call('POST', `${at}/vectors`)
    expect(v.status).toBeGreaterThanOrEqual(400)
    expect(JSON.stringify(v.body)).not.toContain('sekret')
    const r = (await call('POST', `${at}/search`, { question: 'refund' })).body
    expect(r.passages[0].document).toBe('refunds')
    expect(r.warnings.length).toBeGreaterThan(0)
  })

  it('has a model sort again only when one is chosen, and its cost counts for the day', async () => {
    await call('PUT', '/v1/models/gpt-example', { provider: 'openai', inputPerMTok: 1, outputPerMTok: 10, enabled: true })
    await call('PATCH', at, { settings: { embedding: null, search: { methods: ['keyword'] } } })
    await call('POST', `${at}/questions`, { question: 'parcel', documents: [], quotes: [{ document: 'delivery', text: 'A parcel arrives in 6 days.' }] })
    expect((await call('POST', `${at}/questions`, { question: 'x', documents: [], quotes: [{ document: 'delivery', text: 'It never arrives.' }] })).status).toBe(400)
    const free = (await call('POST', `${at}/compare`)).body
    expect([asked, free.asked]).toEqual([[], undefined])
    expect(free.ways[0]).toMatchObject({ answerable: 3, unanswerable: 0, silent: null, rerank: null })

    const before = (await p.services.budgets.usageToday(T)).costUsd
    answer = { none: false, order: ['delivery#2'] }
    const paid = (await call('POST', `${at}/compare`, { rerank: 'gpt-example' })).body
    expect(paid.asked.calls).toBe(asked.length)
    expect(paid.asked.costUsd).toBeCloseTo(0.002 * asked.length, 10)
    expect((await p.services.budgets.usageToday(T)).costUsd - before).toBeCloseTo(paid.asked.costUsd, 10)
    expect(paid.ways.find((w: any) => w.rerank)).toMatchObject({ rerank: 'gpt-example', current: false })

    await call('PATCH', at, { settings: { search: { rerank: 'gpt-example' } } })
    expect((await call('POST', `${at}/search`, { question: 'parcel' })).body).toMatchObject({ passages: [{ id: 'delivery#2' }, { id: 'delivery#1' }], sorted: { model: 'gpt-example', read: 2, chosen: 1 } })
    answer = { none: true, order: [] }
    expect((await call('POST', `${at}/search`, { question: 'parcel' })).body).toMatchObject({ found: false, passages: [] })
    await call('PATCH', at, { settings: { search: { rerank: null } } })
  })

  it('writes the lines of context when it is asked to, and no answer shows them', async () => {
    expect((await call('POST', `${at}/context`)).status).toBe(400)
    const saved = (await call('PATCH', at, { settings: { context: 'gpt-example' } })).body
    expect(saved.withoutContext).toBe(2)
    expect((await call('GET', at)).body.contextWork).toMatchObject({ calls: 2 })
    answer = { context: 'About courier trips.' }
    const before = (await p.services.budgets.usageToday(T)).costUsd
    expect((await call('POST', `${at}/context`)).body).toMatchObject({ done: 2, left: 0, empty: 0 })
    expect((await p.services.budgets.usageToday(T)).costUsd - before).toBeCloseTo(0.004, 10)
    const r = (await call('POST', `${at}/search`, { question: 'courier' })).body
    expect(r.passages).toHaveLength(2)
    expect(JSON.stringify(r)).not.toMatch(/courier/)
    expect((await call('POST', `${at}/context`, undefined, 'client-staff')).status).toBe(403)
  })

  it('refuses a change from a role that only looks, and an unknown base', async () => {
    expect((await call('POST', `${at}/documents`, { title: 'x', data: 'y' }, 'client-staff')).status).toBe(403)
    expect((await call('GET', '/v1/knowledge/none')).status).toBe(404)
  })
})
