import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createApp, type Platform } from '@ap/control-api'
import { miniPlatform, T } from './helpers.ts'

/** A decision on a memory counts once: a screen that is out of date is told so. */

let p: Platform
let app: ReturnType<typeof createApp>
beforeAll(async () => {
  p = await miniPlatform([])
  app = createApp(p, { apiKey: 'sekret' })
})
afterAll(() => p.close())

const post = async (path: string) => {
  const res = await app.request(path, { method: 'POST', headers: { authorization: 'Bearer sekret', 'x-tenant-id': T, 'x-role': 'agency-owner', 'content-type': 'application/json' }, body: '{}' })
  return { status: res.status, body: await res.json() as any }
}
const make = (text: string) => p.services.memory.propose(T, { scope: 'global', text })
const statusOf = async (id: string) => (await p.services.memory.list(T)).find((m) => m.id === id)!.status

describe('memory decisions', () => {
  it('never approves what was rejected, and says it was rejected', async () => {
    const id = await make('a')
    expect((await post(`/v1/memories/${id}/reject`)).status).toBe(200)
    const late = await post(`/v1/memories/${id}/approve`)
    expect(late.status).toBe(409)
    expect(JSON.stringify(late.body)).toContain('already rejected')
    expect(await statusOf(id)).toBe('rejected')
  })

  it('retires only what is in use, and keeps 404 for a memory that is not there', async () => {
    const id = await make('b')
    expect((await post(`/v1/memories/${id}/retire`)).status).toBe(409)
    expect((await post(`/v1/memories/${id}/approve`)).status).toBe(200)
    expect((await post(`/v1/memories/${id}/reject`)).status).toBe(409)
    expect((await post(`/v1/memories/${id}/retire`)).status).toBe(200)
    expect((await post(`/v1/memories/${id}/approve`)).status).toBe(409)
    expect((await post('/v1/memories/mem_nope/approve')).status).toBe(404)
  })
})
