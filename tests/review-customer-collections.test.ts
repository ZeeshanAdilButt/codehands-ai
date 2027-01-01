/**
 * Review: the second message of a conversation, sent by a key that names no customer.
 *
 * The API keys screen says: "Of the collections that belong to the customer of a conversation, an answer for a key reads
 * only those that are open to other products and, when the key has a list, on it." The first message of a conversation
 * keeps to that. A later message that sends only `conversation` (the customer is then taken from the conversation) does not.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import type { ModelProvider } from '@ap/ports'

let p: Platform
let app: ReturnType<typeof createApp>
const script: ModelProvider = {
  name: 'script', supports: (m) => m === 'script',
  generate: async (r) => {
    const reply = { action: 'answer', answer: 'It is in the note [1].', cites: [1], found: true }
    return { text: JSON.stringify(reply), json: reply, model: r.model, provider: 'script', tokensIn: 300, tokensOut: 30, costUsd: 0.02 }
  },
}
const T = 'rv-cust'
/** Only in the customer's collections that the key may not read. */
const MARKER = 'zq-marker'
const keys: Record<string, string> = {}
const ask = async (who: string, body: unknown) => {
  const r = await app.request('/v1/x/assistants/desk/ask', { method: 'POST', body: JSON.stringify(body), headers: { authorization: `Bearer ${keys[who]}`, 'content-type': 'application/json' } })
  const text = await r.text()
  return { status: r.status, text, body: JSON.parse(text) as { conversation: { id: string } } }
}
/** The collections the run of the last turn of a conversation searched. */
const searched = async (conversation: string) => {
  const kept = await p.assistants.conversation(T, conversation)
  const events = await p.services.runs.eventsAfter(T, kept.turns.at(-1)!.runId!, 0)
  return events.filter((e) => e.type === 'call.tool').map((e) => (e.data as { input?: { base?: string } }).input?.base).filter(Boolean)
}

beforeAll(async () => {
  p = await createPlatform({ extraProviders: [script], worker: { retryInMs: 0 } })
  app = createApp(p, { apiKey: 'k-test' })
  await p.services.admin.ensureTenant(T)
  await p.knowledge.create(T, { title: 'Shared', api: true }, 'me')
  await p.knowledge.add(T, 'shared', { id: 'paper', title: 'Paper', data: 'The safe is opened on the first of the month.' }, 'me')
  await p.knowledge.create(T, { title: 'Open of c', customer: 'cust-c', api: true }, 'me')
  await p.knowledge.add(T, 'open-of-c', { id: 'note', title: `Note ${MARKER}`, data: `Customer c keeps ${MARKER} in the safe.` }, 'me')
  await p.knowledge.create(T, { title: 'Closed of c', customer: 'cust-c', api: false }, 'me')
  await p.knowledge.add(T, 'closed-of-c', { id: 'private', title: `Private ${MARKER}`, data: `Kept from other products: customer c keeps ${MARKER} in the safe.` }, 'me')
  await p.assistants.create(T, { title: 'Desk', settings: { knowledge: ['shared'], customerKnowledge: true, model: 'script', api: true, show: { customer: 'quotes', admin: 'full' } } }, 'me')
  // a key with a list: the customer's open collection is not on it. And a key with no list, for the closed one
  keys.listed = (await p.apiKeys.create(T, { name: 'listed', scopes: ['chat'], view: 'admin', bases: ['shared'] }, 'test')).key
  keys.all = (await p.apiKeys.create(T, { name: 'all', scopes: ['chat'], view: 'admin' }, 'test')).key
}, 120000)
afterAll(() => p.close())

describe('the second message of a conversation, from a key that names no customer', () => {
  it('reads none of the customer\'s collections that are off the list of the key', async () => {
    const first = await ask('listed', { message: 'What does customer c keep in the safe?', customer: 'cust-c' })
    expect(first.status).toBe(200)
    expect(first.text).not.toContain(MARKER)
    expect(await searched(first.body.conversation.id)).not.toContain('open-of-c')

    // the same conversation, and the body does not say the customer again
    const second = await ask('listed', { message: 'What does customer c keep in the safe?', conversation: first.body.conversation.id })
    expect(second.status).toBe(200)
    expect(await searched(first.body.conversation.id)).not.toContain('open-of-c')
    expect(second.text).not.toContain(MARKER)
  }, 60000)

  it('reads none of the customer\'s collections that are closed to other products', async () => {
    const first = await ask('all', { message: 'What does customer c keep in the safe?', customer: 'cust-c' })
    expect(first.status).toBe(200)
    expect(await searched(first.body.conversation.id)).not.toContain('closed-of-c')

    const second = await ask('all', { message: 'What does customer c keep in the safe?', conversation: first.body.conversation.id })
    expect(second.status).toBe(200)
    // the answer itself carries the passage of the closed collection to the key
    expect(second.text).not.toContain('Kept from other products')
    expect(await searched(first.body.conversation.id)).not.toContain('closed-of-c')
  }, 60000)
})
