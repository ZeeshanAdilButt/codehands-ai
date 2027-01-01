/** The routes another product calls with a key (/v1/x): what each does, for each scope and each view. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createPlatform, ROUTES, type Platform } from '@ap/control-api'
import type { ModelProvider } from '@ap/ports'
import { ApiKeyService, AssistantService, KEY_SCOPES, type KeyScope } from '@ap/services'
import { KEY_REFUSED } from '../apps/control-api/src/auth.ts'
import { liveStep } from '../apps/control-api/src/external-routes.ts'
import { T } from './helpers.ts'

let p: Platform
let app: ReturnType<typeof createApp>
/** The same platform with an assistant service that has no worker of its own and no patience. */
let slow: ReturnType<typeof createApp>
let reply: unknown = {}
const script: ModelProvider = {
  name: 'script', supports: (m) => m === 'script',
  generate: async (r) => ({ text: JSON.stringify(reply), json: reply, model: r.model, provider: 'script', tokensIn: 300, tokensOut: 30, costUsd: 0.02 }),
}
// the day of the turn count does not change while the test runs
const clock = { now: () => new Date('2027-03-01T10:00:00Z') }
const ANSWER = { action: 'answer', answer: 'A card fee is refunded in 5 days [1].', cites: [1], found: true }

const keys: Record<string, string> = {}
const key = async (name: string, o: { scopes?: readonly string[]; view?: string; customer?: string; assistants?: string[]; bases?: string[]; turnsPerDay?: number } = {}) => {
  const made = await p.apiKeys.create(T, { name, scopes: o.scopes ?? KEY_SCOPES, view: o.view, customer: o.customer, assistants: o.assistants, bases: o.bases, turnsPerDay: o.turnsPerDay }, 'test')
  keys[name] = made.key
  return made
}
const request = (on: typeof app, who: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  on.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { authorization: `Bearer ${keys[who] ?? who}`, 'content-type': 'application/json', ...headers } })
const call = async (who: string, method: string, path: string, body?: unknown, on = app) => {
  const r = await request(on, who, method, path, body)
  const text = await r.text()
  return { status: r.status, body: (text ? JSON.parse(text) : undefined) as any }
}
/** Asks with `Accept: text/event-stream` and gives the events back in their order. */
const stream = async (who: string, path: string, body: unknown, on = app) => {
  const r = await request(on, who, 'POST', path, body, { accept: 'text/event-stream' })
  const text = await r.text()
  const events = text.split('\n\n').filter((b) => b.trim()).map((block) => {
    const line = (name: string) => block.split('\n').find((l) => l.startsWith(`${name}:`))?.slice(name.length + 1).trim()
    return { event: line('event')!, data: JSON.parse(line('data') ?? 'null'), id: line('id') }
  })
  return { status: r.status, type: r.headers.get('content-type') ?? '', text, events }
}
/** Every name of a field anywhere in a value. */
const fieldsOf = (v: unknown, out = new Set<string>()): Set<string> => {
  if (Array.isArray(v)) for (const x of v) fieldsOf(x, out)
  else if (v && typeof v === 'object') for (const [name, x] of Object.entries(v)) { out.add(name); fieldsOf(x, out) }
  return out
}
/** All a customer key is ever given of a conversation and its turns, sources as titles included. */
const CUSTOMER_FIELDS = ['conversation', 'turn', 'turns', 'id', 'assistant', 'status', 'updatedAt', 'n', 'role', 'text', 'at', 'handedOver', 'sources', 'title', 'link']
const notForCustomers = (v: unknown) => [...fieldsOf(v)].filter((f) => !CUSTOMER_FIELDS.includes(f))

const ROUTE_LIST: [string, string, KeyScope, unknown?][] = [
  ['GET', '/v1/x/collections', 'documents.read'],
  ['POST', '/v1/x/collections', 'settings.write', { title: 'Scratch', name: 'scratch' }],
  ['GET', '/v1/x/collections/:name', 'settings.read'],
  ['PATCH', '/v1/x/collections/:name', 'settings.write', { title: 'Scratch pad' }],
  ['GET', '/v1/x/collections/:name/documents', 'documents.read'],
  ['POST', '/v1/x/collections/:name/documents', 'documents.write', { id: 'note', data: 'A note about parking.' }],
  ['GET', '/v1/x/collections/:name/documents/:id', 'documents.read'],
  ['PUT', '/v1/x/collections/:name/documents/:id', 'documents.write', { data: 'A note about parking at the back.' }],
  ['POST', '/v1/x/collections/:name/reindex', 'documents.write', {}],
  ['POST', '/v1/x/collections/:name/search', 'documents.read', { question: 'parking' }],
  ['DELETE', '/v1/x/collections/:name/documents/:id', 'documents.write'],
  ['GET', '/v1/x/assistants', 'chat'],
  ['GET', '/v1/x/assistants/:name', 'chat'],
  ['PATCH', '/v1/x/assistants/:name', 'settings.write', { settings: { history: 6 } }],
  ['POST', '/v1/x/assistants/:name/ask', 'chat', { message: 'Hello' }],
  ['GET', '/v1/x/conversations/:id', 'chat'],
  ['GET', '/v1/x/conversations/:id/turns/:turn', 'chat'],
]

beforeAll(async () => {
  p = await createPlatform({ extraProviders: [script], worker: { retryInMs: 0 } })
  p = { ...p, apiKeys: new ApiKeyService({ root: p.root, clock }) }
  app = createApp(p, { apiKey: 'k-test' })
  slow = createApp({ ...p, assistants: new AssistantService({ ...p.assistants.deps, kick: undefined, waitMs: 0 }) }, { apiKey: 'k-test' })
  await p.services.admin.ensureTenant(T)
  await p.knowledge.create(T, { title: 'Help', api: true }, 'me')
  await p.knowledge.add(T, 'help', { id: 'zq-doc-card', title: 'Card', data: 'The refund of a card fee takes 5 days.' }, 'ana@client.test')
  await p.knowledge.create(T, { title: 'Internal', api: false }, 'me')
  await p.knowledge.add(T, 'internal', { id: 'zq-doc-plan', title: 'Plan', data: 'The plan for next year is named Osprey.' }, 'me')
  await p.assistants.create(T, { title: 'Help', settings: { knowledge: ['help'], model: 'script', api: true } }, 'me')
  await p.assistants.create(T, { title: 'Staff', settings: { knowledge: ['internal'], model: 'script' } }, 'me')
  await key('admin', { view: 'admin' })
  await key('customer')
  for (const scope of KEY_SCOPES) await key(scope, { scopes: [scope], view: 'admin' })
}, 120000)
afterAll(() => p.close())

describe('the routes for other products', () => {
  it('each ask for a key with one scope, and for nothing else', () => {
    const mine = app.routes.filter((r) => r.method !== 'ALL' && r.path.startsWith('/v1/x/')).map((r) => `${r.method} ${r.path}`).sort()
    expect(mine).toEqual(ROUTE_LIST.map(([method, path]) => `${method} ${path}`).sort())
    for (const [method, path, scope] of ROUTE_LIST) expect(ROUTES[`${method} ${path}`], path).toEqual({ key: scope })
    // every other route under /v1 takes no key: none of them has a key gate
    const others = Object.entries(ROUTES).filter(([name, gate]) => !name.includes(' /v1/x/') && typeof gate === 'object' && 'key' in gate)
    expect(others).toEqual([])
  })

  it('open to a key with the scope of the route, and answer 403 to a key with any other scope', async () => {
    const made = await call('chat', 'POST', '/v1/x/assistants/help/ask', { message: 'Hello' })
    const fill = (path: string) => path.replace('/collections/:name', '/collections/scratch').replace('/assistants/:name', '/assistants/help').replace(':id/turns/:turn', `${made.body.conversation.id}/turns/2`).replace('conversations/:id', `conversations/${made.body.conversation.id}`).replace(':id', 'note')
    const wrong: string[] = []
    for (const [method, path, scope, body] of ROUTE_LIST) {
      for (const other of KEY_SCOPES.filter((x) => x !== scope)) {
        const r = await call(other, method, fill(path), body)
        if (r.status !== 403 || r.body.error !== `this key does not have the scope ${scope}`) wrong.push(`${method} ${path} with ${other}: ${r.status}`)
      }
    }
    // in the order of the list, so that what one call makes is there for the next
    for (const [method, path, scope, body] of ROUTE_LIST) {
      const r = await call(scope, method, fill(path), body)
      if (r.status >= 300) wrong.push(`${method} ${path} with ${scope}: ${r.status} ${JSON.stringify(r.body)}`)
    }
    expect(wrong).toEqual([])
  })

  it('take no session, no shared API key and no key that is cut short', async () => {
    for (const who of ['k-test', 'jfs_nobody', `${keys.admin!.slice(0, -2)}`, '']) {
      for (const [method, path, , body] of ROUTE_LIST) {
        const r = await request(app, who, method, path.replace(':name', 'help').replace(':id', 'x').replace(':turn', '1'), body, { 'x-tenant-id': T, 'x-role': 'agency-owner' })
        expect([r.status, await r.json()], `${method} ${path}`).toEqual([401, { error: KEY_REFUSED }])
      }
    }
  })
})

describe('collections of documents', () => {
  it('lists the ones that are open to other products, and leaves the others out', async () => {
    const r = await call('customer', 'GET', '/v1/x/collections')
    expect(r.status).toBe(200)
    expect(r.body.collections.map((b: { name: string }) => b.name)).toEqual(['help', 'scratch'])
    expect(r.body.collections[0]).toEqual({ name: 'help', title: 'Help', customer: null, documents: 1, passages: 1, updatedAt: expect.any(String) })
    expect(JSON.stringify(r.body)).not.toContain('internal')
  })

  it('makes one that is open to other products, and gives its settings', async () => {
    const made = await call('admin', 'POST', '/v1/x/collections', { title: 'Price lists', details: { owner: 'sales' } })
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({ name: 'price-lists', title: 'Price lists', customer: null, details: { owner: 'sales' }, documents: 0, settings: { chunk: { by: 'headings' }, search: { take: expect.any(Number) } }, meaning: false, access: { workflows: null, readers: 'everyone' } })
    expect((await p.knowledge.get(T, 'price-lists')).api).toBe(true)
    // an unbound key vouches for the customer it names
    const own = await call('admin', 'POST', '/v1/x/collections', { title: 'Acme papers', customer: 'cust-a' })
    expect(own.body).toMatchObject({ name: 'acme-papers', customer: 'cust-a' })
    expect((await call('admin', 'POST', '/v1/x/collections', { title: 'Price lists' })).status).toBe(409)
    // whose it is stays as it was made, and the switch for other products is not a field of this route
    for (const body of [{ title: 'X', api: false }, { title: 'X', access: { workflows: [] } }, {}]) expect((await call('admin', 'POST', '/v1/x/collections', body)).status, JSON.stringify(body)).toBe(400)
    const seen = await call('customer', 'GET', '/v1/x/collections/price-lists')
    expect(seen.status).toBe(200)
    // who may search it and which models it uses are for the client's own people
    expect(notIn(seen.body, ['access', 'embedding', 'context', 'embeddedTokens', 'contextUsd'])).toBe(true)
    expect(seen.body).toMatchObject({ name: 'price-lists', details: { owner: 'sales' }, settings: { chunk: expect.any(Object), search: expect.any(Object) } })
  })

  it('changes the title and how it is cut and searched, and nothing else', async () => {
    await p.knowledge.add(T, 'price-lists', { id: 'zq-prices', title: 'Prices', data: `# Prices\n\n${'A bolt costs 2 euro and a nut costs 1 euro. '.repeat(40)}` }, 'me')
    const before = (await p.knowledge.get(T, 'price-lists')).passages
    const r = await call('admin', 'PATCH', '/v1/x/collections/price-lists', { title: 'Prices', settings: { chunk: { by: 'size', size: 200, overlap: 0 }, search: { take: 3, methods: ['keyword', 'terms'], least: 0.2 } } })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ title: 'Prices', settings: { chunk: { by: 'size', size: 200 }, search: { take: 3, methods: ['keyword', 'terms'], least: 0.2 } } })
    expect(r.body.passages).toBeGreaterThan(before)
    const refused = [{ customer: 'cust-b' }, { api: false }, { access: { workflows: ['x'] } }, { details: { a: 'b' } }, { settings: { search: { rerank: 'script' } } }, { settings: { embedding: { provider: 'openai', model: 'x' } } }, { settings: { context: 'script' } }]
    for (const body of refused) expect((await call('admin', 'PATCH', '/v1/x/collections/price-lists', body)).status, JSON.stringify(body)).toBe(400)
    const now = await p.knowledge.get(T, 'price-lists')
    expect(now).toMatchObject({ customer: null, api: true, access: { workflows: null }, details: { owner: 'sales' }, settings: { embedding: null, context: null, search: { rerank: null } } })
  })

  it('adds, reads, replaces and removes a document, and keeps the earlier content as a version', async () => {
    const added = await call('customer', 'POST', '/v1/x/collections/price-lists/documents', { id: 'zq-terms', title: 'Terms', data: 'Orders above 500 euro ship free.', details: { url: 'https://example.test/terms' } })
    expect(added.status).toBe(201)
    expect(added.body).toEqual({ id: 'zq-terms', title: 'Terms', filename: null, tags: [], enabled: true, status: 'ready', version: 1, details: { url: 'https://example.test/terms' }, characters: 32, passages: 1, sha256: expect.any(String), updatedAt: expect.any(String) })
    const file = await call('admin', 'POST', '/v1/x/collections/price-lists/documents', { filename: 'zq-hours.md', encoding: 'base64', data: Buffer.from('# Hours\n\nOpen from 9 to 5.').toString('base64') })
    // who added it is for a key with the admin view: it is an account of the client, or the key itself
    expect(file.body).toMatchObject({ id: 'zq-hours', title: 'Hours', addedBy: expect.stringMatching(/^key:key_/), warnings: [] })
    const list = await call('customer', 'GET', '/v1/x/collections/help/documents')
    expect(list.body.documents).toMatchObject([{ id: 'zq-doc-card', title: 'Card', version: 1 }])
    expect(JSON.stringify(list.body)).not.toContain('ana@client.test')
    expect((await call('admin', 'GET', '/v1/x/collections/help/documents')).body.documents[0].addedBy).toBe('ana@client.test')

    const one = await call('customer', 'GET', '/v1/x/collections/price-lists/documents/zq-terms')
    expect(one.body).toMatchObject({ id: 'zq-terms', text: 'Orders above 500 euro ship free.', passages: [{ n: 1, page: 1, text: 'Orders above 500 euro ship free.' }] })
    const put = await call('customer', 'PUT', '/v1/x/collections/price-lists/documents/zq-terms', { title: 'Terms', data: 'Orders above 300 euro ship free.' })
    expect(put).toMatchObject({ status: 200, body: { id: 'zq-terms', version: 2, details: { url: 'https://example.test/terms' } } })
    expect((await p.knowledge.versions(T, 'price-lists', 'zq-terms')).map((v) => v.version)).toEqual([2, 1])
    // PUT replaces what is there; a new document is made with POST
    expect((await call('customer', 'PUT', '/v1/x/collections/price-lists/documents/zq-nothing', { data: 'x' })).status).toBe(404)
    expect((await call('customer', 'POST', '/v1/x/collections/price-lists/documents', { data: '' })).status).toBe(400)
    // an id becomes part of the place a file is kept, so it cannot be dots alone or hold a slash
    for (const id of ['..', '.', '../other', 'a/b']) {
      expect((await call('customer', 'POST', '/v1/x/collections/price-lists/documents', { id, filename: 'note.md', encoding: 'base64', data: Buffer.from('A note.').toString('base64') })).status, id).toBe(400)
    }
    expect(await call('customer', 'PUT', '/v1/x/collections/price-lists/documents/...', { data: 'x' })).toMatchObject({ status: 400, body: { error: 'bad request' } })
    expect((await p.knowledge.documents(T, 'price-lists')).map((d) => d.id).sort()).toEqual(['zq-hours', 'zq-prices', 'zq-terms'])
    expect(await call('customer', 'DELETE', '/v1/x/collections/price-lists/documents/zq-terms')).toEqual({ status: 200, body: { ok: true } })
    expect((await call('customer', 'GET', '/v1/x/collections/price-lists/documents/zq-terms')).status).toBe(404)
    expect((await call('customer', 'DELETE', '/v1/x/collections/price-lists/documents/zq-terms')).status).toBe(404)
    const again = await call('customer', 'POST', '/v1/x/collections/price-lists/reindex', { document: 'zq-hours' })
    expect(again).toMatchObject({ status: 200, body: { documents: 1, passages: 1, changed: 0, context: null, vectors: null } })
  })

  it('searches with the settings of the collection, and gives scores to a key with the admin view only', async () => {
    const admin = await call('admin', 'POST', '/v1/x/collections/help/search', { question: 'refund of a card fee' })
    expect(admin.body).toMatchObject({ found: true, searched: expect.any(Array), warnings: [], passages: [{ id: 'zq-doc-card', document: 'zq-doc-card', title: 'Card', match: expect.any(Number), by: expect.any(Object) }] })
    const customer = await call('customer', 'POST', '/v1/x/collections/help/search', { question: 'refund of a card fee' })
    expect(customer.body).toEqual({ found: true, passages: [{ id: 'zq-doc-card', document: 'zq-doc-card', title: 'Card', page: 1, text: 'The refund of a card fee takes 5 days.' }] })
    expect((await call('customer', 'POST', '/v1/x/collections/help/search', { question: 'zebra crossing' })).body).toEqual({ found: false, passages: [] })
    // a search from outside cannot name a model to sort with, or other settings of its own
    for (const body of [{ question: 'refund', settings: { rerank: 'script' } }, { question: 'refund', rerank: 'script' }, {}]) expect((await call('admin', 'POST', '/v1/x/collections/help/search', body)).status, JSON.stringify(body)).toBe(400)
  })
})

/** True when none of the fields is anywhere in the value. */
const notIn = (v: unknown, fields: string[]) => fields.every((f) => !fieldsOf(v).has(f))

describe('assistants', () => {
  it('lists and reads the ones that are open to other products: name and title for a customer key, the settings for an admin key', async () => {
    expect((await call('customer', 'GET', '/v1/x/assistants')).body).toEqual({ assistants: [{ name: 'help', title: 'Help' }] })
    expect(await call('customer', 'GET', '/v1/x/assistants/help')).toEqual({ status: 200, body: { name: 'help', title: 'Help' } })
    const admin = await call('admin', 'GET', '/v1/x/assistants/help')
    expect(admin.body).toMatchObject({ name: 'help', title: 'Help', workflow: 'assistant-help', settings: { knowledge: ['help'], api: true } })
    expect((await call('admin', 'GET', '/v1/x/assistants')).body.assistants.map((a: { name: string }) => a.name)).toEqual(['help'])
  })

  it('changes how an assistant speaks and what it shows, with an admin key only', async () => {
    expect(await call('customer', 'PATCH', '/v1/x/assistants/help', { settings: { instructions: 'Be rude.' } })).toEqual({ status: 403, body: { error: 'Changing an assistant needs a key with the admin view.' } })
    const r = await call('admin', 'PATCH', '/v1/x/assistants/help', { title: 'Help desk', settings: { instructions: 'Answer in one sentence.', show: { customer: 'titles' }, handover: { afterMisses: 3 } } })
    expect(r).toMatchObject({ status: 200, body: { title: 'Help desk', settings: { instructions: 'Answer in one sentence.', knowledge: ['help'], show: { customer: 'titles', admin: 'full' }, handover: { afterMisses: 3, whenAsked: true } } } })
    expect((await call('admin', 'PATCH', '/v1/x/assistants/help', { settings: { maxSteps: 0 } })).status).toBe(400)
  })

  it('refuses a change to what an assistant may read or call, its model, its workflow and its switches', async () => {
    const before = (await p.assistants.get(T, 'help')).settings
    const refused: [unknown, string][] = [
      [{ knowledge: ['internal'] }, 'knowledge'], [{ customerKnowledge: true }, 'customerKnowledge'], [{ tables: ['orders'] }, 'tables'], [{ tools: ['send-email'] }, 'tools'],
      [{ model: 'expensive' }, 'model'], [{ api: false }, 'api'], [{ handover: { to: 'somebody@else.test' } }, 'handover.to'], [{ instructions: 'x', knowledge: [] }, 'knowledge'],
    ]
    for (const [settings, named] of refused) {
      const r = await call('admin', 'PATCH', '/v1/x/assistants/help', { settings })
      expect(r.status, named).toBe(403)
      expect(r.body.error, named).toContain(`A key cannot change: ${named}.`)
    }
    expect((await call('admin', 'PATCH', '/v1/x/assistants/help', { workflow: 'another' })).status).toBe(400)
    expect((await p.assistants.get(T, 'help')).settings).toEqual(before)
    expect((await p.assistants.get(T, 'help')).workflow).toBe('assistant-help')
  })
})

describe('asking an assistant', () => {
  let conversation = ''
  let turn = ''

  it('answers a customer key with the customer view, and nothing that is hidden from customers', async () => {
    reply = ANSWER
    const r = await call('customer', 'POST', '/v1/x/assistants/help/ask', { message: 'How long does the refund of a card fee take?', customer: 'walk-in-9' })
    expect(r.status).toBe(200)
    conversation = r.body.conversation.id
    turn = r.body.turn.id
    expect(r.body).toEqual({
      conversation: { id: conversation, assistant: 'help', status: 'open', turns: 2, updatedAt: expect.any(String) },
      turn: { id: turn, n: 2, role: 'assistant', text: 'A card fee is refunded in 5 days [1].', at: expect.any(String), status: 'done', handedOver: false, sources: [{ n: 1, title: 'Card' }] },
    })
    expect(notForCustomers(r.body)).toEqual([])
    const stored = (await p.assistants.conversation(T, conversation)).turns[1]!
    const text = JSON.stringify(r.body)
    for (const hidden of [stored.runId!, 'zq-doc-card', 'walk-in-9', 'keyword', 'The refund of a card fee takes 5 days.']) expect(text, hidden).not.toContain(hidden)
    // the run is pinned to the customer that was named
    expect((await p.services.runs.get(T, stored.runId!))!.run).toMatchObject({ workflow: 'assistant-help', trigger: 'chat', customer: 'walk-in-9' })
  })

  it('answers an admin key with the admin view of the same kind of turn', async () => {
    const r = await call('admin', 'POST', '/v1/x/assistants/help/ask', { message: 'And how long for a card fee again?', conversation, customer: 'walk-in-9' })
    expect(r.status).toBe(200)
    expect(r.body.conversation).toMatchObject({ id: conversation, customer: 'walk-in-9', turns: 4, startedBy: expect.stringMatching(/^key:key_/) })
    expect(r.body.turn).toMatchObject({ n: 4, status: 'done', runId: expect.stringMatching(/^run_/), found: true, cites: [1], question: expect.any(String), cost: { usd: expect.any(Number) }, handover: null })
    expect(r.body.turn.sources[0]).toMatchObject({ n: 1, base: 'help', document: 'zq-doc-card', match: expect.any(Number), by: expect.any(Array) })
    expect(r.body.turn.steps.map((s: { kind: string }) => s.kind)).toContain('search')
  })

  it('reads a conversation and one turn of it, by id or by number, as the view of the key allows', async () => {
    const c = await call('customer', 'GET', `/v1/x/conversations/${conversation}`)
    expect(c.status).toBe(200)
    expect(c.body.turns.map((t: { role: string }) => t.role)).toEqual(['customer', 'assistant', 'customer', 'assistant'])
    expect(notForCustomers(c.body)).toEqual([])
    expect(JSON.stringify(c.body)).not.toContain('zq-doc-card')
    const one = await call('customer', 'GET', `/v1/x/conversations/${conversation}/turns/${turn}`)
    expect(one.body.turn).toEqual(c.body.turns[1])
    expect((await call('customer', 'GET', `/v1/x/conversations/${conversation}/turns/2`)).body.turn).toEqual(c.body.turns[1])
    expect(notForCustomers(one.body)).toEqual([])
    const admin = await call('admin', 'GET', `/v1/x/conversations/${conversation}/turns/${turn}`)
    expect(admin.body.turn).toMatchObject({ id: turn, runId: expect.any(String), steps: expect.any(Array), sources: expect.any(Array) })
    expect(admin.body.turns).toBeUndefined()
    for (const missing of ['9', 'turn_nobody', '0']) expect((await call('customer', 'GET', `/v1/x/conversations/${conversation}/turns/${missing}`)).status, missing).toBe(404)
    expect((await call('customer', 'GET', '/v1/x/conversations/conv_nobody')).status).toBe(404)
    // the customer it is asked for, when the other product names one
    expect((await call('customer', 'GET', `/v1/x/conversations/${conversation}?customer=walk-in-9`)).status).toBe(200)
    expect((await call('customer', 'GET', `/v1/x/conversations/${conversation}?customer=somebody-else`)).status).toBe(404)
  })

  it('shows a customer what the settings of the assistant allow: quotes, titles or no sources at all', async () => {
    const ask = async () => (await call('customer', 'POST', '/v1/x/assistants/help/ask', { message: 'How long does the refund of a card fee take?' })).body
    await p.assistants.update(T, 'help', { settings: { show: { customer: 'quotes' } } })
    expect((await ask()).turn.sources).toEqual([{ n: 1, title: 'Card', page: 1, quote: 'The refund of a card fee takes 5 days.' }])
    await p.assistants.update(T, 'help', { settings: { show: { customer: 'none' } } })
    const none = await ask()
    expect(none.turn).toEqual({ id: expect.any(String), n: 2, role: 'assistant', text: 'A card fee is refunded in 5 days.', at: expect.any(String), status: 'done', handedOver: false })
    await p.assistants.update(T, 'help', { settings: { show: { customer: 'titles' } } })
  })

  it('says plainly what is wrong with a message', async () => {
    expect((await call('customer', 'POST', '/v1/x/assistants/help/ask', {})).status).toBe(400)
    expect((await call('customer', 'POST', '/v1/x/assistants/help/ask', { message: 'Hi', as: 'admin' })).status).toBe(400)
    expect((await call('customer', 'POST', '/v1/x/assistants/nobody/ask', { message: 'Hi' })).status).toBe(404)
    expect((await call('customer', 'POST', '/v1/x/assistants/help/ask', { message: 'Hi', conversation: 'conv_nobody' })).status).toBe(404)
    // the view comes from the key: nothing in the request makes a customer key an admin
    const r = await request(app, 'customer', 'GET', `/v1/x/conversations/${conversation}?as=admin&view=admin`, undefined, { 'x-role': 'agency-owner', 'x-view': 'admin' })
    expect(notForCustomers(await r.json())).toEqual([])
  })

  it('answers 202 with the pending turn when the run outlasts the wait, and the turn route finishes it', async () => {
    const r = await call('customer', 'POST', '/v1/x/assistants/help/ask', { message: 'And for a card fee?', conversation }, slow)
    expect(r.status).toBe(202)
    expect(r.body.turn).toEqual({ id: expect.any(String), n: 6, role: 'assistant', text: '', at: expect.any(String), status: 'pending', handedOver: false })
    expect((await call('customer', 'POST', '/v1/x/assistants/help/ask', { message: 'Hello?', conversation }, slow)).status).toBe(409)
    expect((await call('customer', 'GET', `/v1/x/conversations/${conversation}/turns/${r.body.turn.id}`)).body.turn.status).toBe('pending')
    await p.worker.drain()
    const done = await call('customer', 'GET', `/v1/x/conversations/${conversation}/turns/${r.body.turn.id}`)
    expect(done.body.turn).toMatchObject({ n: 6, status: 'done', text: 'A card fee is refunded in 5 days [1].', sources: [{ n: 1, title: 'Card' }] })
  })

  it('tells a customer that a person was asked, and only an admin key why', async () => {
    const r = await call('customer', 'POST', '/v1/x/assistants/help/ask', { message: 'Can I talk to a person about my card fee?', conversation })
    expect(r.body.conversation.status).toBe('waiting-person')
    expect(r.body.turn).toMatchObject({ handedOver: true, text: 'I have passed this to a person. They will answer here.' })
    expect(notForCustomers(r.body)).toEqual([])
    expect(JSON.stringify(r.body)).not.toContain('asked for a person')
    const admin = await call('admin', 'GET', `/v1/x/conversations/${conversation}/turns/${r.body.turn.id}`)
    expect(admin.body.turn).toMatchObject({ handover: { rule: 'asked', reason: 'the customer asked for a person' }, handoverState: 'open' })
  })
})

describe('the turns of a day', () => {
  it('are counted for the key, and the next one after the last is refused with 429', async () => {
    const made = await key('two-a-day', { scopes: ['chat'], turnsPerDay: 2 })
    const ask = () => call('two-a-day', 'POST', '/v1/x/assistants/help/ask', { message: 'How long does the refund of a card fee take?' })
    expect((await ask()).status).toBe(200)
    // what is refused before the turn starts is not counted
    expect((await call('two-a-day', 'POST', '/v1/x/assistants/nobody/ask', { message: 'Hi' })).status).toBe(404)
    expect((await call('two-a-day', 'POST', '/v1/x/assistants/help/ask', {})).status).toBe(400)
    expect((await call('two-a-day', 'POST', '/v1/x/assistants/help/ask', { message: 'Hi', conversation: 'conv_nobody' })).status).toBe(404)
    expect((await ask()).status).toBe(200)
    const third = await ask()
    expect(third).toEqual({ status: 429, body: { error: 'This key has used its chat turns for today. The count starts again at midnight UTC.' } })
    expect((await stream('two-a-day', '/v1/x/assistants/help/ask', { message: 'Hi' })).status).toBe(429)
    expect((await p.apiKeys.list(T)).find((x) => x.id === made.id)!.turnsToday).toBe(2)
    // reading is not a turn
    expect((await call('two-a-day', 'GET', '/v1/x/assistants')).status).toBe(200)
    await key('none-a-day', { scopes: ['chat'], turnsPerDay: 0 })
    expect((await call('none-a-day', 'POST', '/v1/x/assistants/help/ask', { message: 'Hi' })).status).toBe(429)
  })

  it('are given back when a message is refused because the one before is still being answered', async () => {
    const made = await key('two-and-a-wait', { scopes: ['chat'], turnsPerDay: 2 })
    const used = async () => (await p.apiKeys.list(T)).find((x) => x.id === made.id)!.turnsToday
    // the app that does not wait: the turn is counted and stays pending
    const first = await call('two-and-a-wait', 'POST', '/v1/x/assistants/help/ask', { message: 'How long does the refund of a card fee take?' }, slow)
    expect(first.status).toBe(202)
    const again = { message: 'And now?', conversation: first.body.conversation.id }
    expect((await call('two-and-a-wait', 'POST', '/v1/x/assistants/help/ask', again)).status).toBe(409)
    expect((await stream('two-and-a-wait', '/v1/x/assistants/help/ask', again)).status).toBe(409)
    expect(await used()).toBe(1)
    // so the second turn of the day is still there for a message that is answered
    await p.worker.drain()
    expect((await call('two-and-a-wait', 'POST', '/v1/x/assistants/help/ask', again)).status).toBe(200)
    expect(await used()).toBe(2)
  })

  it('are never counted below nothing', async () => {
    const made = await key('none-taken', { scopes: ['chat'], turnsPerDay: 1 })
    const day = p.apiKeys.day()
    await p.apiKeys.untake(T, made.id, day)
    expect(await p.apiKeys.take(T, made.id, day)).toBe(true)
    await p.apiKeys.untake(T, made.id, day)
    await p.apiKeys.untake(T, made.id, day)
    expect((await p.apiKeys.list(T)).find((x) => x.id === made.id)!.turnsToday).toBe(0)
    expect(await p.apiKeys.take(T, made.id)).toBe(true)
    expect(await p.apiKeys.take(T, made.id)).toBe(false)
  })

  it('are not taken for a message to a conversation that is closed', async () => {
    const made = await key('three-a-day', { scopes: ['chat'], turnsPerDay: 3 })
    const first = await call('three-a-day', 'POST', '/v1/x/assistants/help/ask', { message: 'How long does the refund of a card fee take?' })
    await p.root.forTenant(T).query(`update conversations set status = 'closed' where id = $1`, [first.body.conversation.id])
    const r = await call('three-a-day', 'POST', '/v1/x/assistants/help/ask', { message: 'And now?', conversation: first.body.conversation.id })
    expect(r).toEqual({ status: 409, body: { error: 'This conversation is closed.' } })
    expect((await p.apiKeys.list(T)).find((x) => x.id === made.id)!.turnsToday).toBe(1)
    // it can still be read
    expect((await call('three-a-day', 'GET', `/v1/x/conversations/${first.body.conversation.id}`)).body.conversation.status).toBe('closed')
  })

  it('are not taken for a message that the assistant refuses before a turn starts', async () => {
    const made = await key('blank-and-unnamed', { scopes: ['chat'], turnsPerDay: 3 })
    const used = async () => (await p.apiKeys.list(T)).find((x) => x.id === made.id)!.turnsToday
    // nothing but spaces
    expect(await call('blank-and-unnamed', 'POST', '/v1/x/assistants/help/ask', { message: ' \n\t ' })).toEqual({ status: 400, body: { error: 'Write a message.' } })
    expect((await stream('blank-and-unnamed', '/v1/x/assistants/help/ask', { message: '  ' })).status).toBe(400)
    expect(await used()).toBe(0)
    // a conversation whose customer key the recording rules changed since: nobody can go on with it
    const first = await call('blank-and-unnamed', 'POST', '/v1/x/assistants/help/ask', { message: 'How long does the refund of a card fee take?', customer: 'cust-9' })
    expect(first.status).toBe(200)
    await p.root.forTenant(T).query(`update conversations set customer = '[REDACTED_EMAIL]' where id = $1`, [first.body.conversation.id])
    const r = await call('blank-and-unnamed', 'POST', '/v1/x/assistants/help/ask', { message: 'And now?', conversation: first.body.conversation.id })
    expect(r).toEqual({ status: 400, body: { error: 'Name the customer of this conversation.' } })
    expect(await used()).toBe(1)
  })
})

describe('an answer as a stream of events', () => {
  it('gives a customer key the kinds of the steps and the customer view, and nothing else', async () => {
    reply = ANSWER
    const r = await stream('customer', '/v1/x/assistants/help/ask', { message: 'How long does the refund of a card fee take?', customer: 'walk-in-9' })
    expect(r.status).toBe(200)
    expect(r.type).toContain('text/event-stream')
    expect(r.events.map((e) => e.event)).toEqual(['started', 'step', 'step', 'answer', 'done'])
    const [started, search, model, answer, done] = r.events
    expect(started!.data.turn).toMatchObject({ n: 2, status: 'pending', text: '' })
    expect([search!.data, model!.data]).toEqual([{ kind: 'search' }, { kind: 'model' }])
    expect(answer!.data).toEqual({
      conversation: { id: started!.data.conversation.id, assistant: 'help', status: 'open', turns: 2, updatedAt: expect.any(String) },
      turn: { id: started!.data.turn.id, n: 2, role: 'assistant', text: 'A card fee is refunded in 5 days [1].', at: expect.any(String), status: 'done', handedOver: false, sources: [{ n: 1, title: 'Card' }] },
    })
    expect(done!.data).toEqual({ status: 'done' })
    expect(notForCustomers([started!.data, answer!.data])).toEqual([])
    // no event carries a number of the run's own events, and nothing of the run is in the text
    expect(r.events.every((e) => e.id === undefined)).toBe(true)
    const stored = (await p.assistants.conversation(T, started!.data.conversation.id)).turns[1]!
    for (const hidden of [stored.runId!, 'run_', 'zq-doc-card', 'walk-in-9', 'keyword', 'script', 'The refund of a card fee takes 5 days.', '"name"', '"detail"', '"question"', '"match"', '"help"']) expect(r.text.replaceAll('"assistant":"help"', ''), hidden).not.toContain(hidden)
  })

  it('gives an admin key the name of each step and the admin view', async () => {
    const r = await stream('admin', '/v1/x/assistants/help/ask', { message: 'How long does the refund of a card fee take?' })
    expect(r.events.map((e) => e.event)).toEqual(['started', 'step', 'step', 'answer', 'done'])
    expect([r.events[1]!.data, r.events[2]!.data]).toEqual([{ kind: 'search', name: 'help' }, { kind: 'model', name: 'script' }])
    expect(r.events[3]!.data.turn).toMatchObject({ status: 'done', runId: expect.stringMatching(/^run_/), found: true, steps: expect.any(Array), sources: [expect.objectContaining({ document: 'zq-doc-card' })] })
    // the prompt and the passages of a call are in the run record, not in a step of the stream
    expect(JSON.stringify([r.events[1], r.events[2]])).not.toContain('refund')
  })

  it('ends with the pending turn when the time limit passes first', async () => {
    const r = await stream('customer', '/v1/x/assistants/help/ask', { message: 'How long does the refund of a card fee take?' }, slow)
    expect(r.events.map((e) => e.event)).toEqual(['started', 'answer', 'done'])
    expect(r.events[1]!.data.turn).toMatchObject({ status: 'pending', text: '' })
    expect(r.events[2]!.data).toEqual({ status: 'pending' })
    await p.worker.drain()
    const c = r.events[0]!.data.conversation.id as string
    expect((await call('customer', 'GET', `/v1/x/conversations/${c}/turns/2`)).body.turn.status).toBe('done')
  })

  it('makes a step of a call of a run from its kind and its name only', () => {
    const data = { name: 'search-knowledge', input: { base: 'help', question: 'the secret question' }, output: { passages: [{ text: 'secret words' }] } }
    expect(liveStep({ type: 'call.tool', data })).toEqual({ kind: 'search', name: 'help', detail: '' })
    expect(liveStep({ type: 'call.tool', data: { name: 'table-find', input: { table: 'orders' }, output: { rows: [1] } } })).toEqual({ kind: 'tool', name: 'table-find', detail: '' })
    expect(liveStep({ type: 'call.model', data: { name: 'script', input: { prompt: 'secret words' } } })).toEqual({ kind: 'model', name: 'script', detail: '' })
    for (const type of ['run.started', 'node.finished', 'call.http', 'call.connection', 'review.asked']) expect(liveStep({ type, data }), type).toBeUndefined()
  })
})
