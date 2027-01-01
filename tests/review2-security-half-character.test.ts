/**
 * Review, second round, the routes for other products (/v1/x): a text the database cannot keep. The first round found
 * the zero character, and the fix refuses it in plain words before anything is written or counted. The same database
 * refuses one more kind of text: half of a character pair. JSON writes a character outside the basic plane (an emoji,
 * say) as two halves, `\ud83d\ude00`. One half alone (`\ud800`) is valid JSON, and a text cut in the middle of an emoji
 * ends in one. Where such a text goes into a JSON column, the call still answers 500 in the words of the database, and
 * a chat message takes a turn of the day that is not given back.
 *
 * Real platform. Only the model is a script.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import type { ModelProvider } from '@ap/ports'
import { KEY_SCOPES } from '@ap/services'

let p: Platform
let app: ReturnType<typeof createApp>
const reply = { action: 'answer', answer: 'Done.', found: true }
const script: ModelProvider = {
  name: 'script', supports: (m) => m === 'script',
  generate: async (r) => ({ text: JSON.stringify(reply), json: reply, model: r.model, provider: 'script', tokensIn: 100, tokensOut: 10, costUsd: 0.01 }),
}
const W = 'halves'
/** Half of a pair, as it is written in the body of a call. */
const HALF = '\\ud800'
let secret = ''

/** The body is sent as it is written here: JSON.stringify would not write a half pair this way in every runtime. */
const call = async (method: string, path: string, body: string) => {
  const r = await app.request(path, { method, body, headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' } })
  return { status: r.status, text: await r.text() }
}
/** Everything a call could have written or counted. */
const state = async () => JSON.stringify({
  bases: (await p.knowledge.list(W)).map((b) => [b.name, b.title, b.documents]),
  assistants: (await p.assistants.list(W)).map((a) => [a.name, a.revision]),
  conversations: await p.root.forTenant(W).query('select count(*)::int as n from conversations'),
  turns: await p.root.forTenant(W).query('select count(*)::int as n from conversation_turns'),
  runs: await p.root.forTenant(W).query('select count(*)::int as n from runs'),
  taken: (await p.apiKeys.list(W)).map((k) => [k.name, k.turnsToday]),
})

beforeAll(async () => {
  p = await createPlatform({ extraProviders: [script], worker: { retryInMs: 0 } })
  app = createApp(p, { apiKey: 'k-test' })
  await p.services.admin.ensureTenant(W)
  await p.knowledge.create(W, { title: 'Help', api: true }, 'me')
  await p.assistants.create(W, { title: 'Desk', settings: { knowledge: [], grounded: false, model: 'script', api: true } }, 'me')
  secret = (await p.apiKeys.create(W, { name: 'all', scopes: KEY_SCOPES, view: 'admin', turnsPerDay: 50 }, 'test')).key
}, 180000)
afterAll(() => p.close())

describe('a text with half of a character pair in it', () => {
  const calls: [string, string, string, string][] = [
    ['a chat message', 'POST', '/v1/x/assistants/desk/ask', `{"message":"Where is my order ${HALF}"}`],
    ['the instructions of an assistant', 'PATCH', '/v1/x/assistants/desk', `{"settings":{"instructions":"Be kind ${HALF}"}}`],
    ['the details of a new collection', 'POST', '/v1/x/collections', `{"title":"Notes","details":{"note":"a${HALF}b"}}`],
    ['the details of a new document', 'POST', '/v1/x/collections/help/documents', `{"id":"half","title":"Half","data":"A note.","details":{"note":"${HALF}"}}`],
  ]
  for (const [what, method, path, body] of calls) {
    it(`in ${what}: the call is answered or refused in plain words, never with 500 in the words of the database`, async () => {
      const before = await state()
      const r = await call(method, path, body)
      expect.soft(r.status, r.text).toBeLessThan(500)
      expect.soft(r.text).not.toContain('syntax')
      // a call that is refused writes nothing and takes no turn of the day
      if (r.status >= 400) expect.soft(await state()).toBe(before)
    })
  }

  it('in a chat message that is refused: the turn of the day that was taken for it is given back', async () => {
    const taken = async () => (await p.apiKeys.list(W)).find((k) => k.name === 'all')!.turnsToday
    const before = await taken()
    const r = await call('POST', '/v1/x/assistants/desk/ask', `{"message":"Where is my parcel ${HALF}"}`)
    // control: the message was not answered
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect(await taken()).toBe(before)
  })
})
