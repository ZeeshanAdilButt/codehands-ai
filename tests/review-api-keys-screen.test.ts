/**
 * Review: the sentence of the scope "Change settings" on the API keys screen, held against what the route lets a key do.
 *
 * The screen says: "With the view of your own people and no customer chosen, also change the title of an assistant,
 * how it speaks and what it shows." The owner decides on that sentence whether another product gets the scope.
 * The route (PATCH /v1/x/assistants/:name) also lets the key turn off "answer only from what was found", change when
 * a person takes over, and raise the number of model steps per turn. Either the sentence says so or the route refuses.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import { scopeWords } from '../apps/console/web/src/api-keys.ts'

let p: Platform
let app: ReturnType<typeof createApp>
const T = 'rv-keys'
let key = ''
const patch = async (settings: unknown) => {
  const r = await app.request('/v1/x/assistants/help', { method: 'PATCH', body: JSON.stringify({ settings }), headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } })
  return r.status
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
    expect(await patch({ instructions: 'Be short.' })).toBe(200)
    expect(await patch({ show: { customer: 'titles' } })).toBe(200)
  })

  it('does not let the key turn off "answer only from what was found", which the sentence does not name', async () => {
    expect(said).not.toMatch(/only from|found|ground/i)
    expect(await patch({ grounded: false })).toBe(403)
    expect((await p.assistants.get(T, 'help')).settings.grounded).toBe(true)
  })

  it('does not let the key stop the handover to a person, which the sentence does not name', async () => {
    expect(said).not.toMatch(/person|hand|takes over/i)
    expect(await patch({ handover: { whenAsked: false, afterMisses: 0, topics: [] } })).toBe(403)
    expect((await p.assistants.get(T, 'help')).settings.handover).toMatchObject({ whenAsked: true, afterMisses: 2 })
  })

  it('does not let the key raise the model steps of a turn, which the sentence does not name', async () => {
    expect(said).not.toMatch(/step|cost|long/i)
    const before = (await p.assistants.get(T, 'help')).settings.maxSteps
    expect(await patch({ maxSteps: before + 3 })).toBe(403)
  })
})
