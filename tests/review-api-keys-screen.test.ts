/**
 * Review: the sentence of the scope "Change settings" on the API keys screen, held against what the route lets a key do.
 *
 * The screen says: "With the view of your own people and no customer chosen, also change the title of an assistant,
 * how it speaks and what it shows." The owner decides on that sentence whether another product gets the scope.
 * The route (PATCH /v1/x/assistants/:name) also lets the key turn off "answer only from what was found", change when
 * a person takes over, and raise the number of model steps per turn, as docs/external-api.md lists. For each of
 * these, either the sentence on the screen names it or the route refuses it. The smallest fix is the sentence.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import { scopeWords } from '../apps/console/web/src/api-keys.ts'

let p: Platform
let app: ReturnType<typeof createApp>
const T = 'rv-keys'
let key = ''
const refused = async (settings: unknown) => {
  const r = await app.request('/v1/x/assistants/help', { method: 'PATCH', body: JSON.stringify({ settings }), headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } })
  return r.status === 403
}

beforeAll(async () => {
  p = await createPlatform({ worker: { retryInMs: 0 } })
  app = createApp(p, { apiKey: 'k-test' })
  await p.services.admin.ensureTenant(T)
  await p.knowledge.create(T, { title: 'Help', api: true }, 'me')
  await p.assistants.create(T, { title: 'Help', settings: { knowledge: ['help'], api: true, handover: { whenAsked: true, afterMisses: 2 } } }, 'me')
  key = (await p.apiKeys.create(T, { name: 'settings', scopes: ['settings.write'], view: 'admin' }, 'test')).key
}, 120000)
afterAll(() => p.close())

describe('what the screen says a key with "Change settings" may change of an assistant', () => {
  const said = scopeWords('settings.write')[1]

  it('covers what the sentence names: how it speaks and what it shows', async () => {
    expect(said).toContain('how it speaks and what it shows')
    expect(await refused({ instructions: 'Be short.' })).toBe(false)
    expect(await refused({ show: { customer: 'titles' } })).toBe(false)
  })

  it('names that the key can turn off "answer only from what was found", or the route refuses it', async () => {
    const named = /only from|what was found|beyond its sources/i.test(said)
    expect(named || (await refused({ grounded: false }))).toBe(true)
  })

  it('names that the key can change when a person takes over, or the route refuses it', async () => {
    const named = /person|hand|takes over/i.test(said)
    expect(named || (await refused({ handover: { whenAsked: false, afterMisses: 0, topics: [] } }))).toBe(true)
  })

  it('names that the key can raise the model steps of a turn, or the route refuses it', async () => {
    const named = /steps|how far|how long/i.test(said)
    const before = (await p.assistants.get(T, 'help')).settings.maxSteps
    expect(named || (await refused({ maxSteps: before + 3 }))).toBe(true)
  })
})
