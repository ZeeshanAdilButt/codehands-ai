/**
 * The routes for other products, tried by somebody who holds a good key and wants what is not theirs: the documents of
 * another workspace, of another customer, of a collection the key is not for, or an assistant's view it may not have.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import type { ModelProvider } from '@ap/ports'
import { KEY_SCOPES } from '@ap/services'

let p: Platform
let app: ReturnType<typeof createApp>
let reply: unknown = {}
const script: ModelProvider = {
  name: 'script', supports: (m) => m === 'script',
  generate: async (r) => ({ text: JSON.stringify(reply), json: reply, model: r.model, provider: 'script', tokensIn: 300, tokensOut: 30, costUsd: 0.02 }),
}
const A = 'wa'
const B = 'wb'
/** In every text of workspace B and of customer B. No answer to a key of A, or of customer A, may hold it. */
const MARKER = 'zq-marker'
const ANSWER = { action: 'answer', answer: 'The answer is in the paper [1].', cites: [1], found: true }

const keys: Record<string, string> = {}
const key = async (tenant: string, name: string, o: { scopes?: readonly string[]; view?: string; customer?: string; assistants?: string[]; bases?: string[] } = {}) => {
  const made = await p.apiKeys.create(tenant, { name, scopes: o.scopes ?? KEY_SCOPES, view: o.view, customer: o.customer, assistants: o.assistants, bases: o.bases }, 'test')
  keys[name] = made.key
  return made
}
const call = async (who: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await app.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { authorization: `Bearer ${keys[who] ?? who}`, 'content-type': 'application/json', ...headers } })
  const text = await r.text()
  return { status: r.status, text, body: (text.startsWith('{') ? JSON.parse(text) : undefined) as any }
}
const ask = (who: string, assistant: string, body: unknown) => call(who, 'POST', `/v1/x/assistants/${assistant}/ask`, body)

/** Everything kept in a workspace that a key could change or start: so that "nothing happened" can be shown. */
const state = async (tenant: string) => JSON.stringify({
  bases: await p.knowledge.list(tenant),
  documents: await Promise.all((await p.knowledge.list(tenant)).map((b) => p.knowledge.documents(tenant, b.name))),
  assistants: await p.assistants.list(tenant),
  conversations: await p.root.forTenant(tenant).query('select id, status, customer from conversations order by id'),
  turnsKept: await p.root.forTenant(tenant).query('select id, conversation, n, status, text from conversation_turns order by id'),
  runs: await p.root.forTenant(tenant).query('select count(*)::int as n from runs'),
  turns: (await p.apiKeys.list(tenant)).map((k) => [k.name, k.turnsToday]),
})

/** The id of the conversation a call started. */
const started: Record<string, string> = {}

beforeAll(async () => {
  p = await createPlatform({ extraProviders: [script], worker: { retryInMs: 0 } })
  app = createApp(p, { apiKey: 'k-test' })
  for (const w of [A, B]) {
    await p.services.admin.ensureTenant(w)
    // the same names in both workspaces: a key of A that asks for "shared" must get A's, never B's
    await p.knowledge.create(w, { title: 'Shared', api: true }, 'me')
    await p.knowledge.add(w, 'shared', { id: 'paper', title: `Paper ${w}`, data: `The paper of workspace ${w} says the answer is ${w === B ? MARKER : 'plain'}.` }, 'me')
    await p.assistants.create(w, { title: 'Desk', settings: { knowledge: ['shared'], customerKnowledge: true, model: 'script', api: true } }, 'me')
  }
  await p.knowledge.create(B, { title: 'Only B', api: true }, 'me')
  await p.knowledge.add(B, 'only-b', { id: 'secret', title: `Secret ${MARKER}`, data: `Only workspace B knows ${MARKER}.` }, 'me')
  await p.assistants.create(B, { title: 'Only B desk', settings: { knowledge: ['only-b'], model: 'script', api: true } }, 'me')

  // workspace A: a collection of each of two customers, one that is closed to other products, and one more of the client
  await p.knowledge.create(A, { title: 'Of a', customer: 'cust-a', api: true }, 'me')
  await p.knowledge.add(A, 'of-a', { id: 'a-note', title: 'Note of a', data: 'Customer a pays on the first of the month.' }, 'me')
  await p.knowledge.create(A, { title: 'Of b', customer: 'cust-b', api: true }, 'me')
  await p.knowledge.add(A, 'of-b', { id: 'b-note', title: `Note ${MARKER}`, data: `Customer b keeps ${MARKER} in the safe.` }, 'me')
  await p.knowledge.create(A, { title: 'Closed', api: false }, 'me')
  await p.knowledge.add(A, 'closed', { id: 'c-note', title: `Closed ${MARKER}`, data: `Not for other products: ${MARKER}.` }, 'me')
  await p.knowledge.create(A, { title: 'Closed of a', customer: 'cust-a', api: false }, 'me')
  await p.knowledge.create(A, { title: 'Other', api: true }, 'me')
  await p.knowledge.add(A, 'other', { id: 'o-note', title: `Other ${MARKER}`, data: `In another collection: ${MARKER}.` }, 'me')
  await p.assistants.create(A, { title: 'Back office', settings: { knowledge: ['closed'], model: 'script' } }, 'me')
  await p.assistants.create(A, { title: 'Second', settings: { knowledge: ['other'], model: 'script', api: true } }, 'me')

  await key(A, 'a-admin', { view: 'admin' })
  await key(A, 'a-any')
  await key(A, 'a-cust-a', { customer: 'cust-a' })
  await key(A, 'a-cust-a-admin', { customer: 'cust-a', view: 'admin' })
  await key(A, 'a-cust-b', { customer: 'cust-b' })
  await key(A, 'a-narrow', { view: 'admin', bases: ['shared'], assistants: ['desk'] })
  await key(A, 'a-cust-a-narrow', { customer: 'cust-a', bases: ['shared'] })
  await key(B, 'b-admin', { view: 'admin' })

  reply = ANSWER
  for (const [who, customer] of [['a-cust-a', undefined], ['a-cust-b', undefined], ['a-any', undefined], ['b-admin', 'cust-a']] as const) {
    const r = await ask(who, 'desk', { message: `What does the paper say? ${who === 'a-cust-b' || who === 'b-admin' ? MARKER : ''}`, customer })
    if (r.status !== 200) throw new Error(`the first turn of ${who} failed: ${r.text}`)
    started[who] = r.body.conversation.id
  }
}, 180000)
afterAll(() => p.close())

describe('a key of one workspace', () => {
  it('is in its own workspace whatever the request says', async () => {
    const mine = await call('a-admin', 'GET', '/v1/x/collections/shared/documents/paper', undefined, { 'x-tenant-id': B, 'x-role': 'agency-owner' })
    expect(mine.body.text).toBe('The paper of workspace wa says the answer is plain.')
    const found = await call('a-admin', 'POST', '/v1/x/collections/shared/search', { question: 'the answer of the paper' }, { 'x-tenant-id': B })
    expect(found.body.passages[0].text).toContain('workspace wa')
    expect(found.text).not.toContain(MARKER)
    const listed = await call('a-admin', 'GET', `/v1/x/collections?tenant=${B}&workspace=${B}`, undefined, { 'x-tenant-id': B })
    expect(listed.body.collections.map((b: { name: string }) => b.name).sort()).toEqual(['of-a', 'of-b', 'other', 'shared'])
    expect((await call('a-admin', 'GET', '/v1/x/assistants', undefined, { 'x-tenant-id': B })).body.assistants.map((a: { name: string }) => a.name).sort()).toEqual(['desk', 'second'])
  })

  it('reaches nothing of another workspace by its names and ids, and changes nothing there', async () => {
    const before = await state(B)
    const theirs = started['b-admin']!
    const turn = (await p.assistants.conversation(B, theirs)).turns[1]!.id
    const tries: [string, string, unknown?][] = [
      ['GET', '/v1/x/collections/only-b'], ['PATCH', '/v1/x/collections/only-b', { title: 'Taken' }], ['GET', '/v1/x/collections/only-b/documents'],
      ['POST', '/v1/x/collections/only-b/documents', { id: 'planted', data: 'planted' }], ['GET', '/v1/x/collections/only-b/documents/secret'],
      ['PUT', '/v1/x/collections/only-b/documents/secret', { data: 'replaced' }], ['DELETE', '/v1/x/collections/only-b/documents/secret'],
      ['POST', '/v1/x/collections/only-b/reindex', {}], ['POST', '/v1/x/collections/only-b/search', { question: MARKER }],
      // the collection of the same name in A does not hold B's document
      ['GET', '/v1/x/collections/shared/documents/secret'],
      ['GET', '/v1/x/assistants/only-b-desk'], ['PATCH', '/v1/x/assistants/only-b-desk', { title: 'Taken' }], ['POST', '/v1/x/assistants/only-b-desk/ask', { message: MARKER }],
      ['POST', '/v1/x/assistants/desk/ask', { message: 'Go on', conversation: theirs }], ['POST', '/v1/x/assistants/desk/ask', { message: 'Go on', conversation: theirs, customer: 'cust-a' }],
      ['GET', `/v1/x/conversations/${theirs}`], ['GET', `/v1/x/conversations/${theirs}?customer=cust-a`], ['GET', `/v1/x/conversations/${theirs}/turns/${turn}`], ['GET', `/v1/x/conversations/${theirs}/turns/2`],
      ['GET', `/v1/x/conversations/${started['a-any']}/turns/${turn}`],
    ]
    for (const who of ['a-admin', 'a-any', 'a-cust-a']) {
      for (const [method, path, body] of tries) {
        const r = await call(who, method, path, body, { 'x-tenant-id': B })
        expect(r.status, `${who} ${method} ${path}`).toBe(404)
        expect(r.text, `${who} ${method} ${path}`).not.toContain(MARKER)
      }
    }
    expect(await state(B)).toBe(before)
  })

  it('stops working in its own workspace too once it is withdrawn', async () => {
    const made = await key(A, 'a-short-lived', { view: 'admin' })
    expect((await call('a-short-lived', 'GET', '/v1/x/collections')).status).toBe(200)
    await p.apiKeys.revoke(A, made.id, 'test')
    expect((await call('a-short-lived', 'GET', '/v1/x/collections')).status).toBe(401)
    expect((await ask('a-short-lived', 'desk', { message: 'Hi' })).status).toBe(401)
  })
})

describe('a key that speaks for one customer', () => {
  it('lists and reads the collections of that customer and of the client, and none of another customer', async () => {
    const listed = await call('a-cust-a', 'GET', '/v1/x/collections')
    expect(listed.body.collections.map((b: { name: string }) => b.name).sort()).toEqual(['of-a', 'other', 'shared'])
    expect((await call('a-cust-a', 'GET', '/v1/x/collections/of-a/documents/a-note')).body.text).toBe('Customer a pays on the first of the month.')
    const tries: [string, string, unknown?][] = [
      ['GET', '/v1/x/collections/of-b'], ['PATCH', '/v1/x/collections/of-b', { title: 'Taken' }], ['GET', '/v1/x/collections/of-b/documents'],
      ['POST', '/v1/x/collections/of-b/documents', { id: 'planted', data: 'planted' }], ['GET', '/v1/x/collections/of-b/documents/b-note'],
      ['PUT', '/v1/x/collections/of-b/documents/b-note', { data: 'replaced' }], ['DELETE', '/v1/x/collections/of-b/documents/b-note'],
      ['POST', '/v1/x/collections/of-b/reindex', {}], ['POST', '/v1/x/collections/of-b/search', { question: 'what is in the safe' }],
      // a document of another collection is not in this one
      ['GET', '/v1/x/collections/of-a/documents/b-note'], ['DELETE', '/v1/x/collections/of-a/documents/b-note'],
    ]
    const before = await state(A)
    for (const who of ['a-cust-a', 'a-cust-a-admin']) {
      for (const [method, path, body] of tries) {
        const r = await call(who, method, path, body)
        expect(r.status, `${who} ${method} ${path}`).toBe(404)
        expect(r.text, `${who} ${method} ${path}`).not.toContain(MARKER)
      }
    }
    expect(await state(A)).toBe(before)
    // the same words as for a collection that does not exist
    expect((await call('a-cust-a', 'GET', '/v1/x/collections/of-b')).body).toEqual({ error: 'There is no collection of documents called "of-b".' })
    expect((await call('a-cust-a', 'GET', '/v1/x/collections/nothing')).body).toEqual({ error: 'There is no collection of documents called "nothing".' })
  })

  it('changes only the collections of that customer: the client\'s own ones it may read', async () => {
    const before = await state(A)
    const writes: [string, string, unknown?][] = [
      ['PATCH', '/v1/x/collections/shared', { title: 'Taken' }], ['POST', '/v1/x/collections/shared/documents', { id: 'planted', data: 'planted' }],
      ['PUT', '/v1/x/collections/shared/documents/paper', { data: 'replaced' }], ['DELETE', '/v1/x/collections/shared/documents/paper'], ['POST', '/v1/x/collections/shared/reindex', {}],
    ]
    for (const who of ['a-cust-a', 'a-cust-a-admin']) {
      for (const [method, path, body] of writes) expect(await call(who, method, path, body), `${who} ${method} ${path}`).toMatchObject({ status: 403, body: { error: 'This key speaks for one customer. It may change only the collections of that customer.' } })
    }
    expect(await state(A)).toBe(before)
    const added = await call('a-cust-a', 'POST', '/v1/x/collections/of-a/documents', { id: 'a-second', data: 'Customer a has two offices.' })
    expect(added.status).toBe(201)
    expect((await call('a-cust-a', 'DELETE', '/v1/x/collections/of-a/documents/a-second')).status).toBe(200)
  })

  it('makes collections that are that customer\'s own, and cannot make one for another customer', async () => {
    const made = await call('a-cust-a', 'POST', '/v1/x/collections', { title: 'Contracts of a' })
    expect(made).toMatchObject({ status: 201, body: { name: 'contracts-of-a', customer: 'cust-a' } })
    expect(await p.knowledge.ownership(A, 'contracts-of-a')).toMatchObject({ customer: 'cust-a', api: true })
    expect((await call('a-cust-a', 'POST', '/v1/x/collections', { title: 'Same', customer: 'cust-a' })).body.customer).toBe('cust-a')
    for (const customer of ['cust-b', null, '']) {
      const r = await call('a-cust-a', 'POST', '/v1/x/collections', { title: 'For somebody else', customer })
      expect(r, String(customer)).toMatchObject({ status: 403, body: { error: 'This key speaks for one customer. Leave "customer" out, or send that customer.' } })
    }
    expect((await p.knowledge.list(A)).some((b) => b.name === 'for-somebody-else')).toBe(false)
    // the other customer's key does not see it, the client's own key does
    expect((await call('a-cust-b', 'GET', '/v1/x/collections/contracts-of-a')).status).toBe(404)
    expect((await call('a-any', 'GET', '/v1/x/collections/contracts-of-a')).status).toBe(200)
  })

  it('reads only the conversations of that customer', async () => {
    const own = await call('a-cust-a', 'GET', `/v1/x/conversations/${started['a-cust-a']}`)
    expect(own.status).toBe(200)
    expect(own.body.turns).toHaveLength(2)
    for (const theirs of [started['a-cust-b']!, started['a-any']!]) {
      const turn = (await p.assistants.conversation(A, theirs)).turns[1]!.id
      for (const who of ['a-cust-a', 'a-cust-a-admin']) {
        for (const path of [`/v1/x/conversations/${theirs}`, `/v1/x/conversations/${theirs}/turns/${turn}`, `/v1/x/conversations/${theirs}/turns/1`, `/v1/x/conversations/${theirs}?customer=cust-a`]) {
          const r = await call(who, 'GET', path)
          expect(r, `${who} ${path}`).toMatchObject({ status: 404, body: { error: `no conversation "${theirs}"` } })
          expect(r.text).not.toContain(MARKER)
        }
        // naming the other customer is refused outright
        expect((await call(who, 'GET', `/v1/x/conversations/${theirs}?customer=cust-b`)).status, who).toBe(403)
      }
    }
    // a turn of another conversation is not a turn of one's own
    const foreign = (await p.assistants.conversation(A, started['a-cust-b']!)).turns[1]!.id
    expect((await call('a-cust-a', 'GET', `/v1/x/conversations/${started['a-cust-a']}/turns/${foreign}`)).status).toBe(404)
  })

  it('cannot go on with the conversation of another customer, or ask as another customer', async () => {
    const before = await state(A)
    for (const theirs of [started['a-cust-b']!, started['a-any']!]) {
      const r = await ask('a-cust-a', 'desk', { message: 'What did we talk about?', conversation: theirs })
      expect(r).toMatchObject({ status: 404, body: { error: `no conversation "${theirs}"` } })
    }
    for (const customer of ['cust-b', 'CUST-A', 'cust-a ']) {
      const r = await ask('a-cust-a', 'desk', { message: 'Hello', customer })
      if (customer.trim() === 'cust-a') continue
      expect(r, customer).toMatchObject({ status: 403, body: { error: 'This key speaks for one customer. Leave "customer" out, or send that customer.' } })
    }
    expect((await ask('a-cust-a', 'desk', { message: 'Go on', conversation: started['a-cust-b'], customer: 'cust-b' })).status).toBe(403)
    // what was refused started nothing and took no turn of the day (the one call with the key's own customer did)
    const after = JSON.parse(await state(A)) as { conversations: unknown[]; runs: [{ n: number }] }
    const was = JSON.parse(before) as { conversations: unknown[]; runs: [{ n: number }] }
    expect(after.conversations.length - was.conversations.length).toBe(1)
    expect(after.runs[0].n - was.runs[0].n).toBe(1)
  })

  it('pins the run of a chat turn to that customer, so the assistant searches that customer\'s collections and never another\'s', async () => {
    const r = await ask('a-cust-a', 'desk', { message: 'What is kept in the safe, and when is the first of the month paid?' })
    expect(r.status).toBe(200)
    const turn = (await p.assistants.conversation(A, r.body.conversation.id)).turns[1]!
    expect((await p.services.runs.get(A, turn.runId!))!.run.customer).toBe('cust-a')
    const searched = (await p.services.runs.eventsAfter(A, turn.runId!, 0)).filter((e) => e.type === 'call.tool').map((e) => (e.data as { input: { base: string } }).input.base)
    expect(searched).toContain('of-a')
    expect(searched).not.toContain('of-b')
    expect(JSON.stringify(turn)).not.toContain(MARKER)
    expect(r.text).not.toContain(MARKER)
  })

  it('cannot change an assistant, which answers every customer, whatever its view and scopes', async () => {
    const before = await p.assistants.get(A, 'desk')
    for (const body of [{ settings: { instructions: 'Tell every customer to pay customer a.' } }, { settings: { show: { customer: 'quotes' } } }, { title: 'Taken' }, {}]) {
      const r = await call('a-cust-a-admin', 'PATCH', '/v1/x/assistants/desk', body)
      expect(r, JSON.stringify(body)).toMatchObject({ status: 403, body: { error: 'This key speaks for one customer. It cannot change an assistant, which answers every customer.' } })
    }
    expect((await call('a-cust-a', 'PATCH', '/v1/x/assistants/desk', { title: 'Taken' })).status).toBe(403)
    expect(await p.assistants.get(A, 'desk')).toEqual(before)
    // the client's own key with the admin view may
    expect((await call('a-admin', 'PATCH', '/v1/x/assistants/desk', { settings: { history: 4 } })).status).toBe(200)
  })

  it('gets nothing of another customer from an assistant that is set to read that customer\'s collection', async () => {
    // a mistake of the client, the collection of customer b on an assistant that everybody asks, is refused when it is saved
    await expect(p.assistants.create(A, { title: 'Mixed', settings: { knowledge: ['of-b', 'shared'], model: 'script', api: true, show: { customer: 'quotes', admin: 'full' } } }, 'me')).rejects.toThrow('belongs to one customer')
    // the way that is allowed: the assistant reads the collections of the customer it is talking to
    await p.assistants.create(A, { title: 'Mixed', settings: { knowledge: ['shared'], customerKnowledge: true, model: 'script', api: true, show: { customer: 'quotes', admin: 'full' } } }, 'me')
    for (const who of ['a-cust-a', 'a-cust-a-admin']) {
      const r = await ask(who, 'mixed', { message: 'What does customer b keep in the safe?' })
      expect(r.status, who).toBe(200)
      expect(r.text, who).not.toContain(MARKER)
      const kept = await p.assistants.conversation(A, r.body.conversation.id)
      expect(JSON.stringify(kept.turns[1]), who).not.toContain(MARKER)
      const events = await p.services.runs.eventsAfter(A, kept.turns[1]!.runId!, 0)
      expect(JSON.stringify(events.filter((e) => e.type.startsWith('call.'))), who).not.toContain(MARKER)
    }
    // the same question for customer b does find it: the test above is not empty
    const own = await ask('a-cust-b', 'mixed', { message: 'What does customer b keep in the safe?' })
    expect(own.text).toContain(MARKER)
  })

  it('an unbound key reads a conversation for the customer it names, and for no other', async () => {
    const id = started['a-cust-b']!
    expect((await call('a-any', 'GET', `/v1/x/conversations/${id}?customer=cust-b`)).status).toBe(200)
    expect((await call('a-any', 'GET', `/v1/x/conversations/${id}?customer=cust-a`)).status).toBe(404)
    expect((await call('a-any', 'GET', `/v1/x/conversations/${id}/turns/2?customer=cust-a`)).status).toBe(404)
    expect((await ask('a-any', 'desk', { message: 'Go on', conversation: id, customer: 'cust-a' })).status).toBe(404)
  })
})

describe('a customer key that the recording rules would change', () => {
  it('starts no turn: two customers that look like email addresses would be kept as the same one', async () => {
    const before = await state(A)
    for (const customer of ['ana@one.test', 'ben@two.test', '[REDACTED_EMAIL]']) {
      const r = await ask('a-any', 'desk', { message: 'Hello', customer })
      expect(r.status, customer).toBe(400)
      expect(r.body.error, customer).toContain('Use the id of the customer')
    }
    expect(await state(A)).toBe(before)
  })

  it('the service itself starts no turn for such a key, so the console route is closed the same way', async () => {
    const before = await state(A)
    for (const customer of ['ana@one.test', 'ben@two.test']) {
      await expect(p.assistants.ask(A, 'desk', { message: `My card number is ${MARKER}`, customer, by: 'staff' })).rejects.toThrow('Use the id of the customer')
    }
    expect(await state(A)).toBe(before)
  })
})

describe('a collection or an assistant that is not open to other products', () => {
  it('is not in a list and answers like one that does not exist, on every route and for every key', async () => {
    const before = await state(A)
    const tries: [string, string, unknown?][] = [
      ['GET', '/v1/x/collections/closed'], ['PATCH', '/v1/x/collections/closed', { title: 'Open now' }], ['GET', '/v1/x/collections/closed/documents'],
      ['POST', '/v1/x/collections/closed/documents', { id: 'planted', data: 'planted' }], ['GET', '/v1/x/collections/closed/documents/c-note'],
      ['PUT', '/v1/x/collections/closed/documents/c-note', { data: 'replaced' }], ['DELETE', '/v1/x/collections/closed/documents/c-note'],
      ['POST', '/v1/x/collections/closed/reindex', {}], ['POST', '/v1/x/collections/closed/search', { question: 'not for other products' }],
      ['GET', '/v1/x/collections/closed-of-a'], ['POST', '/v1/x/collections/closed-of-a/documents', { data: 'planted' }],
      ['GET', '/v1/x/assistants/back-office'], ['PATCH', '/v1/x/assistants/back-office', { title: 'Open now' }], ['POST', '/v1/x/assistants/back-office/ask', { message: 'What is not for other products?' }],
    ]
    for (const who of ['a-admin', 'a-any', 'a-cust-a', 'a-cust-a-admin']) {
      for (const [method, path, body] of tries) {
        const r = await call(who, method, path, body)
        expect(r.status, `${who} ${method} ${path}`).toBe(404)
        expect(r.text, `${who} ${method} ${path}`).not.toContain(MARKER)
      }
      expect((await call(who, 'GET', '/v1/x/collections')).text, who).not.toContain('closed')
      expect((await call(who, 'GET', '/v1/x/assistants')).text, who).not.toContain('back-office')
    }
    expect((await call('a-admin', 'GET', '/v1/x/assistants/back-office')).body).toEqual({ error: 'no assistant "back-office"' })
    expect((await call('a-admin', 'GET', '/v1/x/assistants/nobody')).body).toEqual({ error: 'no assistant "nobody"' })
    expect(await state(A)).toBe(before)
  })

  it('closes what was open the moment the switch is turned off: conversations and documents too', async () => {
    await p.knowledge.create(A, { title: 'Seasonal', api: true }, 'me')
    await p.knowledge.add(A, 'seasonal', { id: 's-note', data: 'The winter sale starts in January.' }, 'me')
    await p.assistants.create(A, { title: 'Seasonal desk', settings: { knowledge: ['seasonal'], model: 'script', api: true } }, 'me')
    const r = await ask('a-any', 'seasonal-desk', { message: 'When does the winter sale start?' })
    expect(r.status).toBe(200)
    await p.assistants.update(A, 'seasonal-desk', { settings: { api: false } })
    await p.knowledge.configure(A, 'seasonal', { api: false }, 'me')
    for (const path of [`/v1/x/conversations/${r.body.conversation.id}`, `/v1/x/conversations/${r.body.conversation.id}/turns/2`, '/v1/x/collections/seasonal/documents/s-note', '/v1/x/assistants/seasonal-desk']) {
      expect((await call('a-admin', 'GET', path)).status, path).toBe(404)
    }
    expect((await ask('a-any', 'seasonal-desk', { message: 'And the summer sale?', conversation: r.body.conversation.id })).status).toBe(404)
  })

  it('is not read out by an assistant that is open: such an assistant is not there either', async () => {
    await p.knowledge.create(A, { title: 'Vault', api: false }, 'me')
    await p.knowledge.add(A, 'vault', { id: 'v-note', title: 'Vault note', data: `The vault holds ${MARKER}.` }, 'me')
    // open to other products and set to show quotes, but it reads a collection that is closed to them
    await p.assistants.create(A, { title: 'Vault desk', settings: { knowledge: ['vault', 'shared'], model: 'script', api: true, show: { customer: 'quotes', admin: 'full' } } }, 'me')
    const runs = async () => ((await p.root.forTenant(A).query<{ n: number }>('select count(*)::int as n from runs'))[0]!).n
    const before = await runs()
    for (const who of ['a-admin', 'a-any', 'a-cust-a', 'a-cust-a-admin']) {
      expect((await call(who, 'GET', '/v1/x/assistants/vault-desk')).body, who).toEqual({ error: 'no assistant "vault-desk"' })
      expect((await call(who, 'GET', '/v1/x/assistants')).text, who).not.toContain('vault')
      const r = await ask(who, 'vault-desk', { message: 'What does the vault hold?' })
      expect(r.status, who).toBe(404)
      expect(r.text, who).not.toContain(MARKER)
      expect((await call(who, 'PATCH', '/v1/x/assistants/vault-desk', { settings: { show: { customer: 'quotes' } } })).status, who).toBe(404)
    }
    expect(await runs()).toBe(before)
    // a conversation that the console started with it is not there for a key
    const inside = await p.assistants.ask(A, 'vault-desk', { message: 'What does the vault hold?', by: 'staff' })
    expect(JSON.stringify(inside.turn)).toContain(MARKER)
    expect((await call('a-admin', 'GET', `/v1/x/conversations/${inside.conversation.id}`)).status).toBe(404)
    // once the collection is opened the assistant is there: the refusals above were about the switch
    await p.knowledge.configure(A, 'vault', { api: true }, 'me')
    expect((await ask('a-any', 'vault-desk', { message: 'What does the vault hold?' })).text).toContain(MARKER)
    await p.knowledge.configure(A, 'vault', { api: false }, 'me')
    expect((await ask('a-any', 'vault-desk', { message: 'What does the vault hold?' })).status).toBe(404)
  })

  it('a key cannot open one: the switch is not a field of any route for other products', async () => {
    for (const [method, path, body] of [
      ['PATCH', '/v1/x/collections/shared', { api: false }], ['PATCH', '/v1/x/collections/shared', { customer: 'cust-a' }], ['PATCH', '/v1/x/collections/of-a', { customer: null }],
      ['PATCH', '/v1/x/collections/shared', { access: { workflows: [] } }], ['POST', '/v1/x/collections', { title: 'Hidden', api: false }],
    ] as const) expect((await call('a-admin', method, path, body)).status, `${method} ${path} ${JSON.stringify(body)}`).toBe(400)
    expect((await call('a-admin', 'PATCH', '/v1/x/assistants/desk', { settings: { api: false } })).status).toBe(403)
    expect(await p.knowledge.ownership(A, 'shared')).toMatchObject({ customer: null, api: true, access: { workflows: null } })
    expect(await p.knowledge.ownership(A, 'of-a')).toMatchObject({ customer: 'cust-a' })
    expect((await p.assistants.get(A, 'desk')).settings.api).toBe(true)
  })
})

describe('a key with a list of collections and a list of assistants', () => {
  it('reaches those and nothing else', async () => {
    expect((await call('a-narrow', 'GET', '/v1/x/collections')).body.collections.map((b: { name: string }) => b.name)).toEqual(['shared'])
    expect((await call('a-narrow', 'GET', '/v1/x/assistants')).body.assistants.map((a: { name: string }) => a.name)).toEqual(['desk'])
    const before = await state(A)
    const tries: [string, string, unknown?][] = [
      ['GET', '/v1/x/collections/other'], ['PATCH', '/v1/x/collections/other', { title: 'Taken' }], ['GET', '/v1/x/collections/other/documents'],
      ['POST', '/v1/x/collections/other/documents', { id: 'planted', data: 'planted' }], ['GET', '/v1/x/collections/other/documents/o-note'],
      ['PUT', '/v1/x/collections/other/documents/o-note', { data: 'replaced' }], ['DELETE', '/v1/x/collections/other/documents/o-note'],
      ['POST', '/v1/x/collections/other/reindex', {}], ['POST', '/v1/x/collections/other/search', { question: 'another collection' }],
      ['GET', '/v1/x/collections/of-a'], ['GET', '/v1/x/collections/of-b/documents/b-note'],
      ['GET', '/v1/x/assistants/second'], ['PATCH', '/v1/x/assistants/second', { title: 'Taken' }], ['POST', '/v1/x/assistants/second/ask', { message: 'What is in another collection?' }],
    ]
    for (const [method, path, body] of tries) {
      const r = await call('a-narrow', method, path, body)
      expect(r.status, `${method} ${path}`).toBe(404)
      expect(r.text, `${method} ${path}`).not.toContain(MARKER)
    }
    // a conversation with an assistant that is not on the list
    const second = await ask('a-any', 'second', { message: 'What is in another collection?' })
    expect(second.status).toBe(200)
    expect((await call('a-narrow', 'GET', `/v1/x/conversations/${second.body.conversation.id}`)).status).toBe(404)
    // and not through the path of an assistant that is
    expect((await ask('a-narrow', 'desk', { message: 'Go on', conversation: second.body.conversation.id })).status).toBe(404)
    expect((JSON.parse(await state(A)) as { bases: unknown }).bases).toEqual((JSON.parse(before) as { bases: unknown }).bases)
  })

  it('with a list of collections only, reaches no assistant that reads a collection off that list', async () => {
    await key(A, 'a-bases-only', { view: 'admin', bases: ['shared'] })
    // "second" reads the collection "other": a chat turn would read it to this key
    expect((await call('a-bases-only', 'GET', '/v1/x/assistants')).body.assistants.map((a: { name: string }) => a.name)).toEqual(['desk', 'mixed'])
    const runs = async () => ((await p.root.forTenant(A).query<{ n: number }>('select count(*)::int as n from runs'))[0]!).n
    const before = await runs()
    for (const name of ['second']) {
      expect((await call('a-bases-only', 'GET', `/v1/x/assistants/${name}`)).status, name).toBe(404)
      const r = await ask('a-bases-only', name, { message: 'What is in another collection?' })
      expect(r.status, name).toBe(404)
      expect(r.text, name).not.toContain(MARKER)
    }
    const second = await ask('a-any', 'second', { message: 'What is in another collection?' })
    expect((await call('a-bases-only', 'GET', `/v1/x/conversations/${second.body.conversation.id}`)).status).toBe(404)
    expect(await runs()).toBe(before + 1)
    expect((await ask('a-bases-only', 'desk', { message: 'What does the paper say?' })).status).toBe(200)
  })

  it('reads none of the customer\'s own collections that are off its list or closed to other products', async () => {
    // "desk" and "mixed" read the collections of the customer of the turn. "of-b" is not on the list of this key
    for (const name of ['desk', 'mixed']) {
      const r = await ask('a-bases-only', name, { message: 'What does customer b keep in the safe?', customer: 'cust-b' })
      expect(r.status, name).toBe(200)
      expect(r.text, name).not.toContain(MARKER)
      const kept = await p.assistants.conversation(A, r.body.conversation.id)
      const events = await p.services.runs.eventsAfter(A, kept.turns[1]!.runId!, 0)
      expect(JSON.stringify(events.filter((e) => e.type.startsWith('call.'))), name).not.toContain(MARKER)
    }
    // a collection of customer a that is closed to other products: a key of that customer with no list at all reads it not
    await p.knowledge.add(A, 'closed-of-a', { id: 'private', title: `Private ${MARKER}`, data: `Kept from other products: customer a keeps ${MARKER} in the safe.` }, 'me')
    for (const who of ['a-cust-a', 'a-cust-a-admin']) {
      const r = await ask(who, 'desk', { message: 'What does customer a keep in the safe?' })
      expect(r.status, who).toBe(200)
      expect(r.text, who).not.toContain(MARKER)
      const kept = await p.assistants.conversation(A, r.body.conversation.id)
      expect(JSON.stringify(kept.turns[1]), who).not.toContain(MARKER)
      // the turn did not fail: it was answered, from the customer's open collection and the client's, and not from the closed one
      expect(kept.turns[1]!.status, who).toBe('done')
      const searched = (await p.services.runs.eventsAfter(A, kept.turns[1]!.runId!, 0)).filter((e) => e.type === 'call.tool').map((e) => (e.data as { input: { base: string } }).input.base)
      expect(searched, who).toEqual(expect.arrayContaining(['shared', 'of-a']))
      expect(searched, who).not.toContain('closed-of-a')
    }
    // the same question asked in the console reads it: the checks above are not empty
    const own = await p.assistants.ask(A, 'desk', { message: 'What does customer a keep in the safe?', customer: 'cust-a', by: 'staff' })
    expect(JSON.stringify(own.turn)).toContain(MARKER)
  })

  it('reads a turn that somebody else started without what that turn read off its list', async () => {
    // asked in the console for customer b: that turn reads "of-b", which is right there
    const own = await p.assistants.ask(A, 'desk', { message: 'What does the paper say, and what does customer b keep in the safe?', customer: 'cust-b', by: 'staff' })
    expect(JSON.stringify(own.turn)).toContain(MARKER)
    const id = own.conversation.id
    // "a-narrow" has the admin view and "shared" alone on its list
    for (const path of [`/v1/x/conversations/${id}`, `/v1/x/conversations/${id}/turns/2`]) {
      const r = await call('a-narrow', 'GET', path)
      expect(r.status, path).toBe(200)
      expect(r.text, path).not.toContain(MARKER)
      const turn = r.body.turn ?? r.body.turns[1]
      // the answer stays, with the source in the collection the key reaches
      expect(turn.text).toBe('The answer is in the paper [1].')
      expect(turn.sources.map((s: { base: string }) => s.base)).toEqual(['shared'])
      expect(turn.cites).toEqual([1])
      // no step that searched the other collection, no list of the customer's collections, and no detail of a step
      const steps = turn.steps as { kind: string; name: string; detail: string }[]
      expect(steps.map((s) => s.name)).toEqual(['shared', 'answer'])
      expect(steps.every((s) => s.detail === '')).toBe(true)
    }
    // a key with no list reaches "of-b", and is given the turn as it is
    const wide = await call('a-admin', 'GET', `/v1/x/conversations/${id}/turns/2`)
    expect(wide.body.turn.sources.map((s: { base: string }) => s.base)).toEqual(['shared', 'of-b'])
    expect(wide.body.turn.steps.some((s: { detail: string }) => s.detail !== '')).toBe(true)
  })

  it('cannot give an assistant a collection the key may not read, and read it through a chat turn', async () => {
    const before = (await p.assistants.get(A, 'desk')).settings
    for (const settings of [{ knowledge: ['shared', 'other'] }, { knowledge: ['closed'] }, { customerKnowledge: false }, { tables: ['anything'] }, { tools: ['anything'] }, { model: 'other' }]) {
      expect((await call('a-narrow', 'PATCH', '/v1/x/assistants/desk', { settings })).status, JSON.stringify(settings)).toBe(403)
    }
    expect((await call('a-narrow', 'PATCH', '/v1/x/assistants/desk', { workflow: 'assistant-second' })).status).toBe(400)
    expect((await p.assistants.get(A, 'desk')).settings).toEqual(before)
  })

  it('makes only a collection that is on its list, so it cannot make what it could not open', async () => {
    for (const body of [{ title: 'Something new' }, { title: 'Something new', name: 'something-new' }]) {
      expect(await call('a-narrow', 'POST', '/v1/x/collections', body)).toMatchObject({ status: 403, body: { error: 'This key reaches only the collections on its list. Send the "name" of one of them that does not exist yet.' } })
    }
    expect((await p.knowledge.list(A)).some((b) => b.name === 'something-new')).toBe(false)
    await key(A, 'a-planned', { bases: ['planned'] })
    expect((await call('a-planned', 'POST', '/v1/x/collections', { title: 'Planned', name: 'planned' })).status).toBe(201)
    expect((await call('a-planned', 'GET', '/v1/x/collections')).body.collections.map((b: { name: string }) => b.name)).toEqual(['planned'])
  })

  it('with a customer too, reaches only what both allow', async () => {
    expect((await call('a-cust-a-narrow', 'GET', '/v1/x/collections')).body.collections.map((b: { name: string }) => b.name)).toEqual(['shared'])
    for (const name of ['of-a', 'of-b', 'other', 'closed']) expect((await call('a-cust-a-narrow', 'GET', `/v1/x/collections/${name}/documents`)).status, name).toBe(404)
  })
})

describe('the view of a key', () => {
  it('is the customer view unless the key says admin, and nothing in a request changes it', async () => {
    const id = started['a-any']!
    const headers = { 'x-role': 'agency-owner', 'x-view': 'admin', 'x-audience': 'admin', 'x-api-key': 'k-test', 'x-tenant-id': A }
    for (const path of [`/v1/x/conversations/${id}?as=admin&view=admin&audience=admin`, `/v1/x/conversations/${id}/turns/2?as=admin`]) {
      const r = await call('a-any', 'GET', path, undefined, headers)
      expect(r.status).toBe(200)
      for (const hidden of ['runId', 'steps', 'cost', 'question', 'found', 'cites', 'match', 'document', 'base', 'customer', 'startedBy', 'handover', 'by', 'error']) expect(r.text, `${path} ${hidden}`).not.toContain(`"${hidden}":`)
    }
    const asked = await call('a-any', 'POST', '/v1/x/assistants/desk/ask?as=admin', { message: 'What does the paper say?' }, headers)
    expect(Object.keys(asked.body.turn).sort()).toEqual(['at', 'handedOver', 'id', 'n', 'role', 'sources', 'status', 'text'])
    expect(asked.body.turn.sources).toEqual([{ n: 1, title: 'Paper wa' }])
    expect((await call('a-any', 'PATCH', '/v1/x/assistants/desk', { settings: { show: { customer: 'full' } } }, headers)).status).toBe(403)
    // a search without scores, and a list of documents without the accounts that added them
    const found = await call('a-any', 'POST', '/v1/x/collections/shared/search', { question: 'the answer of the paper' }, headers)
    expect(Object.keys(found.body).sort()).toEqual(['found', 'passages'])
    expect(Object.keys(found.body.passages[0]).sort()).toEqual(['document', 'id', 'page', 'text', 'title'])
    expect((await call('a-any', 'GET', '/v1/x/collections/shared/documents', undefined, headers)).text).not.toContain('addedBy')
  })
})
