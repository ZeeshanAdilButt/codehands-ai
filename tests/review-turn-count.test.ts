/**
 * Review: the count of chat turns a key has a day, around a message that is refused.
 *
 * docs/external-api.md says: "A message that is refused with 400, 403 or 404 before the turn starts takes none."
 * And `untake` gives a turn back to "the day", which is the day of the moment it is called, not the day it was taken.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import type { ModelProvider } from '@ap/ports'
import { ApiKeyService, AssistantService } from '@ap/services'

let p: Platform
let app: ReturnType<typeof createApp>
const script: ModelProvider = {
  name: 'script', supports: (m) => m === 'script',
  generate: async (r) => {
    const reply = { action: 'answer', answer: 'A card fee is refunded in 5 days [1].', cites: [1], found: true }
    return { text: JSON.stringify(reply), json: reply, model: r.model, provider: 'script', tokensIn: 300, tokensOut: 30, costUsd: 0.02 }
  },
}
const T = 'rv-turns'
let at = '2027-03-01T10:00:00Z'
const clock = { now: () => new Date(at) }
const used = async (id: string) => (await p.apiKeys.list(T)).find((x) => x.id === id)!.turnsToday

beforeAll(async () => {
  p = await createPlatform({ extraProviders: [script], worker: { retryInMs: 0 } })
  p = { ...p, apiKeys: new ApiKeyService({ root: p.root, clock }) }
  app = createApp(p, { apiKey: 'k-test' })
  await p.services.admin.ensureTenant(T)
  await p.knowledge.create(T, { title: 'Help', api: true }, 'me')
  await p.knowledge.add(T, 'help', { id: 'card', title: 'Card', data: 'The refund of a card fee takes 5 days.' }, 'me')
  await p.assistants.create(T, { title: 'Help', settings: { knowledge: ['help'], model: 'script', api: true } }, 'me')
}, 120000)
afterAll(() => p.close())

describe('the turns of a day', () => {
  it('are not taken for a message of spaces, which is refused with 400 before any turn starts', async () => {
    const made = await p.apiKeys.create(T, { name: 'spaces', scopes: ['chat'], turnsPerDay: 2 }, 'test')
    const ask = (message: string) => app.request('/v1/x/assistants/help/ask', { method: 'POST', body: JSON.stringify({ message }), headers: { authorization: `Bearer ${made.key}`, 'content-type': 'application/json' } })
    const r = await ask('   ')
    expect(r.status).toBe(400)
    expect(await r.json()).toEqual({ error: 'Write a message.' })
    // nothing was started: no conversation, no run
    expect(await p.root.forTenant(T).query('select id from conversations')).toEqual([])
    expect(await used(made.id)).toBe(0)
    // and two of them must not use up the day
    await ask(' \n ')
    expect((await ask('How long does the refund of a card fee take?')).status).toBe(200)
  }, 60000)

  it('are not said to be used up while the only turns taken are ones that will be given back', async () => {
    const made = await p.apiKeys.create(T, { name: 'at-once', scopes: ['chat'], turnsPerDay: 3 }, 'test')
    // the app that does not wait: the first turn is counted and stays pending
    const slow = createApp({ ...p, assistants: new AssistantService({ ...p.assistants.deps, kick: undefined, waitMs: 0 }) }, { apiKey: 'k-test' })
    const ask = (on: typeof app, body: unknown) => on.request('/v1/x/assistants/help/ask', { method: 'POST', body: JSON.stringify(body), headers: { authorization: `Bearer ${made.key}`, 'content-type': 'application/json' } })
    const first = await ask(slow, { message: 'How long does the refund of a card fee take?' })
    expect(first.status).toBe(202)
    const conversation = ((await first.json()) as { conversation: { id: string } }).conversation.id
    expect(await used(made.id)).toBe(1)
    // four messages to the same conversation at the same moment: each is refused because the first is still being answered
    const statuses = (await Promise.all([1, 2, 3, 4].map((n) => ask(slow, { message: `And now? ${n}`, conversation })))).map((r) => r.status)
    // every turn they took was given back
    expect(await used(made.id)).toBe(1)
    // so none of them may be told that the day is used up: two turns of three are still there
    expect(statuses).toEqual([409, 409, 409, 409])
  }, 60000)

  it('are given back to the day they were taken on, not to the day after', async () => {
    const made = await p.apiKeys.create(T, { name: 'midnight', scopes: ['chat'], turnsPerDay: 5 }, 'test')
    // a message that will be refused takes its turn a moment before midnight
    at = '2027-03-01T23:59:59.990Z'
    expect(await p.apiKeys.take(T, made.id)).toBe(true)
    // midnight passes, and another message, which is answered, takes the first turn of the new day
    at = '2027-03-02T00:00:00.010Z'
    expect(await p.apiKeys.take(T, made.id)).toBe(true)
    expect(await used(made.id)).toBe(1)
    // now the refusal of the first message gives its turn back
    await p.apiKeys.untake(T, made.id, '2027-03-01')
    // the turn of the answered message is still counted
    expect(await used(made.id)).toBe(1)
    at = '2027-03-01T10:00:00Z'
  })
})
