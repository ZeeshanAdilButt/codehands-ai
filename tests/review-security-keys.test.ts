/**
 * Review, security: the routes for other products (/v1/x), tried by somebody who holds a good key and wants more than
 * the key is for. Each test states the safe behaviour, so it fails while the defect is there.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import type { ModelProvider } from '@ap/ports'
import { AssistantService, KEY_SCOPES } from '@ap/services'

let p: Platform
let app: ReturnType<typeof createApp>
/** The same platform with an assistant service that has no worker of its own and no patience. */
let slow: ReturnType<typeof createApp>
let reply: unknown = {}
const script: ModelProvider = {
  name: 'script', supports: (m) => m === 'script',
  generate: async (r) => ({ text: JSON.stringify(reply), json: reply, model: r.model, provider: 'script', tokensIn: 300, tokensOut: 30, costUsd: 0.02 }),
}
const W = 'wr'
/** Only in the collections a narrowed key may not read. */
const MARKER = 'zq-marker'
const ANSWER = { action: 'answer', answer: 'It is kept in the safe [1].', cites: [1, 2, 3], found: true }

const keys: Record<string, string> = {}
const key = async (name: string, o: { scopes?: readonly string[]; view?: string; customer?: string; assistants?: string[]; bases?: string[]; turnsPerDay?: number } = {}) => {
  const made = await p.apiKeys.create(W, { name, scopes: o.scopes ?? KEY_SCOPES, view: o.view, customer: o.customer, assistants: o.assistants, bases: o.bases, turnsPerDay: o.turnsPerDay }, 'test')
  keys[name] = made.key
  return made
}
const request = (on: typeof app, who: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  on.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { authorization: `Bearer ${keys[who] ?? who}`, 'content-type': 'application/json', ...headers } })
const call = async (who: string, method: string, path: string, body?: unknown, on = app) => {
  const r = await request(on, who, method, path, body)
  const text = await r.text()
  return { status: r.status, text, body: (text.startsWith('{') ? JSON.parse(text) : undefined) as any }
}
const ask = (who: string, assistant: string, body: unknown, on = app) => call(who, 'POST', `/v1/x/assistants/${assistant}/ask`, body, on)
/** The collections that the run of one turn searched. */
const searchedBy = async (conversation: string, n: number): Promise<string[]> => {
  const kept = await p.assistants.conversation(W, conversation)
  const turn = kept.turns.find((t) => t.n === n)!
  return (await p.services.runs.eventsAfter(W, turn.runId!, 0)).filter((e) => e.type === 'call.tool' && (e.data as { name?: string }).name === 'search-knowledge').map((e) => (e.data as { input: { base: string } }).input.base)
}

beforeAll(async () => {
  p = await createPlatform({ extraProviders: [script], worker: { retryInMs: 0 } })
  app = createApp(p, { apiKey: 'k-test' })
  slow = createApp({ ...p, assistants: new AssistantService({ ...p.assistants.deps, kick: undefined, waitMs: 0 }) }, { apiKey: 'k-test' })
  await p.services.admin.ensureTenant(W)
  await p.knowledge.create(W, { title: 'Shared', api: true }, 'me')
  await p.knowledge.add(W, 'shared', { id: 'paper', title: 'Paper', data: 'The paper says what is kept in the safe: nothing.' }, 'me')
  await p.knowledge.create(W, { title: 'Of a', customer: 'cust-a', api: true }, 'me')
  await p.knowledge.add(W, 'of-a', { id: 'a-note', title: 'Note of a', data: 'Customer a keeps the spare key in the safe.' }, 'me')
  // open to other products, but not on the list of the key "narrow"
  await p.knowledge.create(W, { title: 'Of b', customer: 'cust-b', api: true }, 'me')
  await p.knowledge.add(W, 'of-b', { id: 'b-note', title: `Note ${MARKER}`, data: `Customer b keeps ${MARKER} in the safe.` }, 'me')
  // closed to other products
  await p.knowledge.create(W, { title: 'Closed of a', customer: 'cust-a', api: false }, 'me')
  await p.knowledge.add(W, 'closed-of-a', { id: 'private', title: `Private ${MARKER}`, data: `Kept from other products: customer a keeps ${MARKER} in the safe.` }, 'me')
  await p.assistants.create(W, { title: 'Desk', settings: { knowledge: ['shared'], customerKnowledge: true, model: 'script', api: true, show: { customer: 'quotes', admin: 'full' } } }, 'me')
  await p.assistants.create(W, { title: 'Temp', settings: { knowledge: ['shared'], model: 'script', api: true } }, 'me')

  await key('narrow', { view: 'admin', bases: ['shared'] })
  await key('any')
  await key('cust-a', { customer: 'cust-a' })
  reply = ANSWER
}, 180000)
afterAll(() => p.close())

describe('a key with a list of collections, on a conversation of a customer', () => {
  it('reads none of that customer\'s collections off its list in a later turn that does not name the customer again', async () => {
    // the first turn names the customer: the route narrows what it reads (this part holds today)
    const first = await ask('narrow', 'desk', { message: 'What does customer b keep in the safe?', customer: 'cust-b' })
    expect(first.status).toBe(200)
    expect(await searchedBy(first.body.conversation.id, 2)).toEqual(['shared'])
    expect(first.text).not.toContain(MARKER)
    // the next message of the same conversation leaves "customer" out, as the docs allow: the conversation knows its customer
    const next = await ask('narrow', 'desk', { message: 'And what else does customer b keep in the safe?', conversation: first.body.conversation.id })
    expect(next.status).toBe(200)
    // the key has "shared" on its list and nothing else: "of-b" must not be searched for it
    expect(await searchedBy(first.body.conversation.id, 4)).toEqual(['shared'])
    expect(next.text).not.toContain(MARKER)
  })

  it('reads none of that customer\'s collections that are closed to other products in such a later turn', async () => {
    const first = await ask('any', 'desk', { message: 'What does customer a keep in the safe?', customer: 'cust-a' })
    expect(first.status).toBe(200)
    expect(await searchedBy(first.body.conversation.id, 2)).not.toContain('closed-of-a')
    expect(first.text).not.toContain(MARKER)
    const next = await ask('any', 'desk', { message: 'And what else does customer a keep in the safe?', conversation: first.body.conversation.id })
    expect(next.status).toBe(200)
    // "closed-of-a" has the switch for other products off: no key reads it, whatever the turn names or leaves out
    expect(await searchedBy(first.body.conversation.id, 4)).not.toContain('closed-of-a')
    // the customer view with quotes would hand the passage of the closed collection to the other product
    expect(next.text).not.toContain(MARKER)
  })

  it('reads no passage of a collection off its list from a turn that somebody else started', async () => {
    // asked in the console: that turn reads every collection of the customer, which is right for the console
    const own = await p.assistants.ask(W, 'desk', { message: 'What does customer b keep in the safe?', customer: 'cust-b', by: 'staff' })
    expect(JSON.stringify(own.turn)).toContain(MARKER)
    // control: the collection itself is closed to the key
    expect((await call('narrow', 'GET', '/v1/x/collections/of-b/documents/b-note')).status).toBe(404)
    const r = await call('narrow', 'GET', `/v1/x/conversations/${own.conversation.id}`)
    // either the conversation is not there for this key, or its turns come without what was read off the list
    expect(r.text).not.toContain(MARKER)
  })
})

describe('what an answer gives away to a key that may not know', () => {
  it('a key of one customer cannot find out the names of the collections of another customer by trying to make them', async () => {
    // reading says the same for a name that is taken by another customer and for one that nobody has
    const hidden = await call('cust-a', 'GET', '/v1/x/collections/of-b')
    const none = await call('cust-a', 'GET', '/v1/x/collections/of-nobody')
    expect([hidden.status, none.status]).toEqual([404, 404])
    // making must not tell them apart either: a 409 for "of-b" says that customer b has a collection of that name
    const taken = await call('cust-a', 'POST', '/v1/x/collections', { title: 'Mine', name: 'of-b' })
    expect(taken.status).not.toBe(409)
    expect(taken.text).not.toContain('already')
  })

  it('a key with the scope to change settings, and not the scope to read them, is not given the settings', async () => {
    await key('writer', { scopes: ['settings.write'], view: 'admin' })
    // control: reading is refused by the scope
    expect((await call('writer', 'GET', '/v1/x/collections/shared')).status).toBe(403)
    // a change that changes nothing answers with everything settings.read would have given
    const r = await call('writer', 'PATCH', '/v1/x/collections/shared', {})
    expect(r.body?.settings).toBeUndefined()
    expect(r.body?.access).toBeUndefined()
  })
})

describe('the turns of a day', () => {
  it('are not taken for a message that is refused because the last answer is still being written', async () => {
    const made = await key('three-a-day', { scopes: ['chat'], turnsPerDay: 3 })
    const first = await ask('three-a-day', 'desk', { message: 'What is kept in the safe?' }, slow)
    expect(first.status).toBe(202)
    const turns = async () => (await p.apiKeys.list(W)).find((x) => x.id === made.id)!.turnsToday
    expect(await turns()).toBe(1)
    // refused with 409: no turn was started, so none is counted (as for a conversation that is closed)
    expect((await ask('three-a-day', 'desk', { message: 'Hello?', conversation: first.body.conversation.id }, slow)).status).toBe(409)
    expect((await ask('three-a-day', 'desk', { message: 'Hello?', conversation: first.body.conversation.id }, slow)).status).toBe(409)
    expect(await turns()).toBe(1)
    await p.worker.drain()
  })
})

describe('the turns of a day, asked for at the same moment', () => {
  it('are never more than the key has', async () => {
    const made = await key('two-at-once', { scopes: ['chat'], turnsPerDay: 2 })
    const all = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => ask('two-at-once', 'desk', { message: `What is kept in the safe? (${n})` })))
    expect(all.map((r) => r.status).sort()).toEqual([200, 200, 429, 429, 429, 429])
    expect((await p.apiKeys.list(W)).find((x) => x.id === made.id)!.turnsToday).toBe(2)
  })
})

describe('a message that the database cannot keep', () => {
  it('is refused in plain words, with no error of the server and nothing left behind', async () => {
    const before = (await p.root.forTenant(W).query<{ n: number }>('select count(*)::int as n from conversations'))[0]!.n
    const r = await ask('any', 'desk', { message: 'What is kept in the safe?\u0000' })
    // a zero byte cannot be kept in a text of the database: that is the caller's mistake (400), not the server's (500)
    expect.soft(r.status).toBeLessThan(500)
    expect.soft(r.text).not.toMatch(/byte sequence|0x00|insert into|syntax/i)
    expect.soft((await p.root.forTenant(W).query<{ n: number }>('select count(*)::int as n from conversations'))[0]!.n).toBe(before)
    // the same for the name of a file that is sent as a document
    const file = await call('cust-a', 'POST', '/v1/x/collections/of-a/documents', { id: 'zero', filename: 'a\u0000b.md', data: 'A note that was sent as a file.' })
    expect.soft(file.status).toBeLessThan(500)
  })
})

describe('ids, file names and collection names that try to leave their place', () => {
  it('are refused or kept under the folder of their own collection', async () => {
    const hostile = ['..', '../of-b/b-note', '..\\..\\of-b', 'a/../../b', '%2e%2e', 'of-b/b-note', '.', '...']
    for (const id of hostile) {
      const r = await call('cust-a', 'POST', '/v1/x/collections/of-a/documents', { id, data: 'Planted.' })
      expect(r.status, `id ${id}`).toBe(400)
    }
    for (const filename of ['../../of-b/b-note.md', '..\\..\\of-b\\b-note.md', '..', '.env', '/etc/passwd', 'C:\\Windows\\win.ini']) {
      const r = await call('cust-a', 'POST', '/v1/x/collections/of-a/documents', { id: 'upload', filename, data: 'A note that was sent as a file.' })
      expect([201, 400], `filename ${filename}`).toContain(r.status)
    }
    for (const name of ['../of-b', 'of-b/../x', '..', 'Of-B', 'a b', 'of-b%2f']) {
      const r = await call('any', 'POST', '/v1/x/collections', { title: 'Planted', name })
      expect(r.status, `name ${name}`).toBe(400)
    }
    // every file that is kept is under the folder of the workspace, the collection and the document it belongs to
    const kept = await p.root.forTenant(W).query<{ base: string; id: string; key: string | null }>('select base, id, key from knowledge_documents')
    for (const d of kept.filter((x) => x.key)) {
      expect(d.key!.startsWith(`${W}/knowledge/${d.base}/${d.id}/`), d.key!).toBe(true)
      expect(d.key!.slice(`${W}/knowledge/${d.base}/${d.id}/`.length)).toMatch(/^[\w-][\w.-]*$/)
    }
    // and the document of the other customer is as it was
    expect((await p.knowledge.document(W, 'of-b', 'b-note')).text).toBe(`Customer b keeps ${MARKER} in the safe.`)
    expect((await p.knowledge.documents(W, 'of-b')).map((d) => d.id)).toEqual(['b-note'])
  })
})

describe('a streamed answer that breaks', () => {
  it('tells a customer key nothing of the run: no run id and no words of the server\'s own error', async () => {
    const r = await request(app, 'any', 'POST', '/v1/x/assistants/temp/ask', { message: 'What is kept in the safe?' }, { accept: 'text/event-stream' })
    expect(r.status).toBe(200)
    // the assistant is removed while the answer is on its way: its conversations and their turns go with it
    await p.assistants.remove(W, 'temp', 'me')
    const text = await r.text()
    // whatever the stream does then, a key with the customer view is never given a run id
    expect(text).not.toMatch(/run_[A-Za-z0-9]/)
    expect(text).not.toContain('belongs to the run')
  })
})
