/**
 * The routes for other products (/v1/x), where a call is refused or an answer is cut short: a text the database cannot
 * keep, a stream that fails on the way, a name that is taken, and an answer to a key that may change and not read.
 * In each case: what the key is told, and that it is told nothing of the server or of what it may not see.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import type { ModelProvider } from '@ap/ports'
import { KEY_SCOPES, NO_HALF, NO_ZERO } from '@ap/services'

let p: Platform
let app: ReturnType<typeof createApp>
const reply: unknown = { action: 'answer', answer: 'The safe holds the spare keys [1].', cites: [1], found: true }
const script: ModelProvider = {
  name: 'script', supports: (m) => m === 'script',
  generate: async (r) => ({ text: JSON.stringify(reply), json: reply, model: r.model, provider: 'script', tokensIn: 300, tokensOut: 30, costUsd: 0.02 }),
}
const W = 'refusals'
const Z = '\u0000'

const keys: Record<string, string> = {}
const key = async (name: string, o: { scopes?: readonly string[]; view?: string; customer?: string; bases?: string[]; turnsPerDay?: number } = {}) => {
  const made = await p.apiKeys.create(W, { name, scopes: o.scopes ?? KEY_SCOPES, view: o.view, customer: o.customer, bases: o.bases, turnsPerDay: o.turnsPerDay }, 'test')
  keys[name] = made.key
  return made
}
const request = (on: typeof app, who: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  on.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { authorization: `Bearer ${keys[who]}`, 'content-type': 'application/json', ...headers } })
const call = async (who: string, method: string, path: string, body?: unknown) => {
  const r = await request(app, who, method, path, body)
  const text = await r.text()
  return { status: r.status, text, body: (text.startsWith('{') ? JSON.parse(text) : undefined) as any }
}

/** Everything a call could have written or counted. */
const state = async () => JSON.stringify({
  bases: (await p.knowledge.list(W)).map((b) => [b.name, b.title, b.documents]),
  assistants: (await p.assistants.list(W)).map((a) => [a.name, a.title, a.revision]),
  conversations: await p.root.forTenant(W).query('select count(*)::int as n from conversations'),
  turns: await p.root.forTenant(W).query('select count(*)::int as n from conversation_turns'),
  runs: await p.root.forTenant(W).query('select count(*)::int as n from runs'),
  taken: (await p.apiKeys.list(W)).map((k) => [k.name, k.turnsToday]),
})

beforeAll(async () => {
  p = await createPlatform({ extraProviders: [script], worker: { retryInMs: 0 } })
  app = createApp(p, { apiKey: 'k-test' })
  await p.services.admin.ensureTenant(W)
  await p.knowledge.create(W, { title: 'Shared', api: true }, 'me')
  await p.knowledge.add(W, 'shared', { id: 'safe', title: 'Safe', data: 'The spare keys are kept in the safe.' }, 'me')
  await p.knowledge.create(W, { title: 'Of a', customer: 'cust-a', api: true }, 'me')
  await p.knowledge.create(W, { title: 'Of b', customer: 'cust-b', api: true }, 'me')
  await p.knowledge.create(W, { title: 'Closed', api: false }, 'me')
  await p.assistants.create(W, { title: 'Desk', settings: { knowledge: ['shared'], model: 'script', api: true } }, 'me')
  await key('admin', { view: 'admin' })
  await key('counted', { turnsPerDay: 50 })
  await key('cust-a', { customer: 'cust-a' })
  await key('listed', { bases: ['shared', 'of-b', 'wanted'] })
  await key('writer', { scopes: ['settings.write'], view: 'admin' })
  await key('writer-lister', { scopes: ['settings.write', 'documents.read'], view: 'admin' })
  await key('writer-chat', { scopes: ['settings.write', 'chat'], view: 'admin' })
}, 120000)
afterAll(() => p.close())

describe('a text with a zero character in it', () => {
  it('is refused with 400 in plain words wherever it is in a call, and nothing is written or counted', async () => {
    const started = (await call('counted', 'POST', '/v1/x/assistants/desk/ask', { message: 'What is in the safe?' })).body.conversation.id as string
    const before = await state()
    const calls: [string, string, unknown?][] = [
      ['POST', '/v1/x/collections', { title: `New${Z}` }],
      ['POST', '/v1/x/collections', { title: 'New', customer: `c${Z}` }],
      ['POST', '/v1/x/collections', { title: 'New', details: { note: `a${Z}b` } }],
      ['POST', '/v1/x/collections', { title: 'New', details: { [`a${Z}b`]: 'note' } }],
      ['PATCH', '/v1/x/collections/shared', { title: `Shared${Z}` }],
      ['POST', '/v1/x/collections/shared/documents', { id: 'zero', title: `T${Z}`, data: 'A note.' }],
      ['POST', '/v1/x/collections/shared/documents', { id: 'zero', filename: `a${Z}b.md`, data: 'A note.' }],
      ['POST', '/v1/x/collections/shared/documents', { id: 'zero', tags: [`t${Z}`], data: 'A note.' }],
      ['POST', '/v1/x/collections/shared/documents', { id: 'zero', details: { url: `https://shop.example.test/${Z}` }, data: 'A note.' }],
      ['PUT', '/v1/x/collections/shared/documents/safe', { title: `Safe${Z}`, data: 'The spare keys are kept in the safe.' }],
      ['POST', '/v1/x/collections/shared/search', { question: `safe${Z}` }],
      ['POST', '/v1/x/collections/shared/search', { question: 'safe', tags: [`t${Z}`] }],
      ['PATCH', '/v1/x/assistants/desk', { title: `Desk${Z}` }],
      ['PATCH', '/v1/x/assistants/desk', { settings: { instructions: `Be kind.${Z}` } }],
      ['PATCH', '/v1/x/assistants/desk', { settings: { handover: { topics: [`law${Z}`] } } }],
      ['POST', '/v1/x/assistants/desk/ask', { message: `What is in the safe?${Z}` }],
      ['POST', '/v1/x/assistants/desk/ask', { message: 'What is in the safe?', customer: `c${Z}` }],
      ['POST', '/v1/x/assistants/desk/ask', { message: 'And then?', conversation: `${started}${Z}` }],
      // in the address of a call: in the path and in the query
      ['GET', '/v1/x/collections/sha%00red'],
      ['GET', '/v1/x/collections/shared/documents/sa%00fe'],
      ['DELETE', '/v1/x/collections/shared/documents/sa%00fe'],
      ['GET', '/v1/x/assistants/de%00sk'],
      ['GET', `/v1/x/conversations/${started}%00`],
      ['GET', `/v1/x/conversations/${started}?customer=c%00`],
      ['GET', `/v1/x/conversations/${started}/turns/2%00`],
    ]
    for (const [method, path, body] of calls) {
      const r = await call(path.includes('/assistants/desk/ask') ? 'counted' : 'admin', method, path, body)
      expect([r.status, r.body], `${method} ${path} ${JSON.stringify(body)}`).toEqual([400, { error: NO_ZERO }])
    }
    expect(NO_ZERO).not.toMatch(/byte sequence|0x00|insert into|syntax/i)
    expect(await state()).toBe(before)
  })

  it('is taken out of the content of a document, which is the one text that may hold it', async () => {
    const r = await call('admin', 'POST', '/v1/x/collections/shared/documents', { id: 'with-zero', title: 'Ladder', data: `The ladder is kept${Z} behind the door.` })
    expect(r.status).toBe(201)
    const found = await call('admin', 'POST', '/v1/x/collections/shared/search', { question: 'Where is the ladder kept?' })
    const text = (found.body.passages as { document: string; text: string }[]).find((x) => x.document === 'with-zero')!.text
    expect(text).toContain('ladder')
    expect(text).not.toContain(Z)
  })

  it('is refused by the assistant service itself, so a message from the console leaves no empty conversation either', async () => {
    const before = await state()
    for (const asked of [{ message: `Hello${Z}` }, { message: 'Hello', customer: `c${Z}` }]) {
      await expect(p.assistants.ask(W, 'desk', { ...asked, by: 'staff' })).rejects.toMatchObject({ message: NO_ZERO })
    }
    expect(await state()).toBe(before)
  })
})

describe('a text with half of a character pair in it', () => {
  // one half alone, and the two halves the wrong way round
  const HALF = String.fromCharCode(0xd800)
  const TURNED = String.fromCharCode(0xdc00, 0xd800)
  /** The body as it is written on the wire, with the half as an escape: not every runtime writes it this way by itself. */
  const raw = async (who: string, method: string, path: string, body: unknown) => {
    const written = JSON.stringify(body).replace(/[\ud800-\udfff]/g, (h) => `\\u${h.charCodeAt(0).toString(16)}`)
    const r = await app.request(path, { method, body: written, headers: { authorization: `Bearer ${keys[who]}`, 'content-type': 'application/json' } })
    const text = await r.text()
    return { status: r.status, text, body: (text.startsWith('{') ? JSON.parse(text) : undefined) as any }
  }

  it('is refused with 400 in plain words wherever it is kept, and nothing is written or counted', async () => {
    const before = await state()
    const calls: [string, string, unknown][] = [
      ['POST', '/v1/x/collections', { title: `New${HALF}` }],
      ['POST', '/v1/x/collections', { title: 'New', customer: `c${HALF}` }],
      ['POST', '/v1/x/collections', { title: 'New', details: { note: `a${HALF}b` } }],
      ['POST', '/v1/x/collections', { title: 'New', details: { [`a${HALF}b`]: 'note' } }],
      ['POST', '/v1/x/collections', { title: 'New', details: { note: `a${TURNED}b` } }],
      ['PATCH', '/v1/x/collections/shared', { title: `Shared${HALF}` }],
      ['POST', '/v1/x/collections/shared/documents', { id: 'half', title: 'Half', data: 'A note.', details: { note: HALF } }],
      ['PATCH', '/v1/x/assistants/desk', { settings: { instructions: `Be kind ${HALF}` } }],
      ['POST', '/v1/x/assistants/desk/ask', { message: `What is in the safe ${HALF}` }],
      ['POST', '/v1/x/assistants/desk/ask', { message: 'What is in the safe?', customer: `c${HALF}` }],
    ]
    for (const [method, path, body] of calls) {
      // the key with a day limit sends the messages, the key with the admin view everything else
      const r = await raw(path.endsWith('/ask') ? 'counted' : 'admin', method, path, body)
      expect(r.status, `${method} ${path} ${r.text}`).toBe(400)
      expect(r.body.error, `${method} ${path} ${JSON.stringify(body)}`).toBe(NO_HALF)
    }
    expect(NO_HALF).not.toMatch(/byte sequence|invalid input|insert into|syntax/i)
    expect(await state()).toBe(before)
  })

  it('is not seen in a whole pair, so a text with an emoji in it is kept', async () => {
    const r = await raw('admin', 'POST', '/v1/x/collections/shared/documents', { id: 'smile', title: 'Smile \ud83d\ude00', data: 'A note.', details: { note: '\ud83d\ude00' } })
    expect(r.status, r.text).toBe(201)
  })

  it('does no harm in the content of a document, which is kept as plain text', async () => {
    const r = await raw('admin', 'POST', '/v1/x/collections/shared/documents', { id: 'cut', title: 'Cut', data: `The broom is kept in the hall ${HALF}` })
    expect(r.status, r.text).toBe(201)
  })

  it('is refused by the assistant service itself, so a message from the console is told the same', async () => {
    const before = await state()
    await expect(p.assistants.ask(W, 'desk', { message: `Hello ${HALF}`, by: 'staff' })).rejects.toMatchObject({ message: NO_HALF })
    expect(await state()).toBe(before)
  })
})

describe('a streamed answer that fails on the way', () => {
  it('ends with one fixed event, and the words of the error stay on the server', async () => {
    // the look at what the run has done fails with words no key may read
    const runs = Object.assign(Object.create(p.services.runs), { eventsAfter: async () => { throw new Error('select * from run_events failed for run_Secret123 of workspace refusals') } })
    const broken = createApp({ ...p, services: { ...p.services, runs } }, { apiKey: 'k-test' })
    for (const who of ['cust-a', 'admin']) {
      const r = await request(broken, who, 'POST', '/v1/x/assistants/desk/ask', { message: 'What is in the safe?' }, { accept: 'text/event-stream' })
      expect(r.status).toBe(200)
      const text = await r.text()
      const events = text.split('\n\n').filter((b) => b.trim()).map((block) => [block.split('\n').find((l) => l.startsWith('event:'))!.slice(6).trim(), JSON.parse(block.split('\n').find((l) => l.startsWith('data:'))!.slice(5))])
      expect(events.map((e) => e[0]), who).toEqual(['started', 'error'])
      expect(events[1]![1], who).toEqual({ status: 'failed' })
      expect(text, who).not.toMatch(/run_Secret123|run_events|select|workspace refusals/)
      // the turn is not lost: it is read with the ids of the first event once the run has ended
      const { conversation, turn } = events[0]![1] as { conversation: { id: string }; turn: { id: string } }
      let later = await call(who, 'GET', `/v1/x/conversations/${conversation.id}/turns/${turn.id}`)
      // the worker of this process may still be on the run that the stream started
      for (let i = 0; i < 100 && later.body.turn.status === 'pending'; i++) {
        await p.worker.drain()
        await new Promise((done) => setTimeout(done, 50))
        later = await call(who, 'GET', `/v1/x/conversations/${conversation.id}/turns/${turn.id}`)
      }
      expect([later.status, later.body.turn.status, later.body.turn.text], who).toEqual([200, 'done', 'The safe holds the spare keys [1].'])
    }
  })
})

describe('a name for a new collection that is taken', () => {
  it('is said to be taken only to a key that sees the collection that has it', async () => {
    const before = await state()
    // seen by the key: 409, and the words say so
    for (const [who, name] of [['admin', 'of-b'], ['cust-a', 'of-a'], ['cust-a', 'shared'], ['listed', 'of-b']] as const) {
      const r = await call(who, 'POST', '/v1/x/collections', { title: 'Mine', name })
      expect([r.status, r.body.error], `${who} ${name}`).toEqual([409, `There is already a knowledge base called "${name}".`])
    }
    // not seen: of another customer, or closed to other products. 400, in words that are the same for both
    for (const [who, name] of [['cust-a', 'of-b'], ['cust-a', 'closed'], ['admin', 'closed']] as const) {
      const r = await call(who, 'POST', '/v1/x/collections', { title: 'Mine', name })
      expect([r.status, r.body.error], `${who} ${name}`).toEqual([400, `A collection cannot be called "${name}" in this workspace. Choose another name.`])
      expect(r.text).not.toContain('already')
    }
    // the same when the name is made from the title
    const seen = await call('cust-a', 'POST', '/v1/x/collections', { title: 'Of a' })
    expect([seen.status, seen.body.error]).toEqual([409, 'There is already a knowledge base called "of-a".'])
    const unseen = await call('cust-a', 'POST', '/v1/x/collections', { title: 'Of b' })
    expect([unseen.status, unseen.body.error]).toEqual([400, 'The name that is made from this title cannot be used in this workspace. Send a "name" of your own with the title.'])
    expect(await state()).toBe(before)
    // what the docs say stays true: a name that is free is made, so the refusal itself shows that a name is in use
    expect((await call('listed', 'POST', '/v1/x/collections', { title: 'Wanted', name: 'wanted' })).status).toBe(201)
  })
})

describe('a key that may change settings and not read them', () => {
  it('is not given the settings of a collection back, when it makes one or changes one', async () => {
    const made = await call('writer', 'POST', '/v1/x/collections', { title: 'Made by a writer', name: 'by-writer' })
    expect(made.status).toBe(201)
    expect(Object.keys(made.body).sort()).toEqual(['customer', 'name', 'title', 'updatedAt'])
    const changed = await call('writer', 'PATCH', '/v1/x/collections/by-writer', { title: 'Changed by a writer', settings: { search: { take: 3 } } })
    expect(changed.status).toBe(200)
    expect(changed.body).toMatchObject({ name: 'by-writer', title: 'Changed by a writer' })
    expect(Object.keys(changed.body).sort()).toEqual(['customer', 'name', 'title', 'updatedAt'])
    // the change was made all the same
    expect((await p.knowledge.get(W, 'by-writer')).settings.search.take).toBe(3)
  })

  it('is given what the list of collections gives when it may list them, and the settings when it may read them', async () => {
    const listed = await call('writer-lister', 'PATCH', '/v1/x/collections/by-writer', {})
    expect(Object.keys(listed.body).sort()).toEqual(['customer', 'documents', 'name', 'passages', 'title', 'updatedAt'])
    const all = await call('admin', 'PATCH', '/v1/x/collections/by-writer', {})
    expect(all.body).toMatchObject({ settings: { search: { take: 3 } }, access: expect.anything() })
  })

  it('is not given the settings of an assistant back: reading an assistant takes the scope chat', async () => {
    const changed = await call('writer', 'PATCH', '/v1/x/assistants/desk', { settings: { history: 4 } })
    expect([changed.status, changed.body]).toEqual([200, { name: 'desk', title: 'Desk' }])
    expect((await p.assistants.get(W, 'desk')).settings.history).toBe(4)
    const both = await call('writer-chat', 'PATCH', '/v1/x/assistants/desk', { settings: { history: 5 } })
    expect(both.body.settings.history).toBe(5)
  })
})

describe('a message while the one before is still being answered', () => {
  it('is known to the assistant service before a turn of the day is taken', async () => {
    const waiting = new (p.assistants.constructor as new (d: unknown) => typeof p.assistants)({ ...p.assistants.deps, kick: undefined, waitMs: 0 })
    const first = await waiting.ask(W, 'desk', { message: 'What is in the safe?', by: 'staff' })
    expect(first.turn.status).toBe('pending')
    expect(await p.assistants.answering(W, first.conversation.id)).toBe(true)
    await p.worker.drain()
    // the run has ended: asking writes that down first, so the next message is not held back
    expect(await p.assistants.answering(W, first.conversation.id)).toBe(false)
    expect(await p.assistants.answering(W, 'conv_nobody')).toBe(false)
  })
})

describe('a message that fails after its turn of the day was taken', () => {
  const taken = async () => (await p.apiKeys.list(W)).find((k) => k.name === 'counted')!.turnsToday
  /** Puts another starter of runs in place for one call, and the real one back after it. */
  const withStarter = async <T>(api: (real: typeof p.assistants.deps.starter.api) => typeof p.assistants.deps.starter.api, f: () => Promise<T>): Promise<T> => {
    const deps = p.assistants.deps as { starter: typeof p.assistants.deps.starter }
    const real = deps.starter
    deps.starter = { api: api(real.api.bind(real)) }
    try { return await f() } finally { deps.starter = real }
  }

  it('gets the turn back when no run was started for it, whatever the failure was', async () => {
    const before = await state()
    const r = await withStarter(() => async () => { throw new Error('the queue is away') }, () => call('counted', 'POST', '/v1/x/assistants/desk/ask', { message: 'What is in the safe?' }))
    expect(r.status).toBe(500)
    // the key is told that it failed and under which id, not the words of the error of the server
    expect(r.text).not.toContain('the queue is away')
    expect(r.body).toMatchObject({ error: expect.stringMatching(/^The server could not do this/), requestId: expect.any(String) })
    // no conversation, no turn, no run, and the count of the day as it was
    expect(await state()).toBe(before)
  })

  it('gets it back as a stream too', async () => {
    const before = await taken()
    const r = await withStarter(() => async () => { throw new Error('the queue is away') }, async () => request(app, 'counted', 'POST', '/v1/x/assistants/desk/ask', { message: 'What is in the safe?' }, { accept: 'text/event-stream' }))
    await r.text()
    expect(r.status).toBe(500)
    expect(await taken()).toBe(before)
  })

  it('keeps the turn counted once a run exists for it, also when the start then fails', async () => {
    const before = await taken()
    const r = await withStarter((real) => async (...a) => { await real(...a); throw new Error('the answer of the queue was lost') }, () => call('counted', 'POST', '/v1/x/assistants/desk/ask', { message: 'What is in the safe?' }))
    expect(r.status, r.text).toBe(200)
    expect(await taken()).toBe(before + 1)
  })

  it('is told by the assistant service when a run exists, and never before', async () => {
    const runs: string[] = []
    const down = new (p.assistants.constructor as new (d: unknown) => typeof p.assistants)({ ...p.assistants.deps, starter: { api: async () => { throw new Error('the queue is away') } } })
    await expect(down.ask(W, 'desk', { message: 'What is in the safe?', by: 'staff', started: (id) => runs.push(id) })).rejects.toThrow('the queue is away')
    expect(runs).toEqual([])
    const ok = await p.assistants.ask(W, 'desk', { message: 'What is in the safe?', by: 'staff', started: (id) => runs.push(id) })
    expect(runs).toEqual([ok.turn.runId])
  })
})
