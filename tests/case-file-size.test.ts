import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createApp, createPlatform, seedOrderIntake, type Platform } from '@ap/control-api'

const T = 'demo-shop'

/** A test set that can be exported can be imported again, also past a thousand cases. */

let p: Platform
let app: ReturnType<typeof createApp>
beforeAll(async () => {
  p = await createPlatform()
  await seedOrderIntake(p, T)
  app = createApp(p, { apiKey: 'sekret' })
}, 60_000)
afterAll(() => p.close())

const call = (method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { authorization: 'Bearer sekret', 'x-tenant-id': T, 'x-role': 'agency-owner', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })

describe('a large test set', () => {
  for (const format of ['csv', 'json'] as const) {
    it(`round trips 1010 cases as ${format}`, async () => {
      const db = p.root.forTenant(T)
      await db.query('delete from test_cases')
      const list = Array.from({ length: 1010 }, (_, i) => ({ name: `case ${i}`, input: { subject: `mail ${i}` }, expected: { nodes: { classify: { n: i } } }, tags: ['bulk'] }))
      // the file a 1010 case set exports to
      for (const part of [list.slice(0, 1000), list.slice(1000)]) {
        expect((await call('POST', '/v1/workflows/order-intake/tests/import', { format: 'json', text: JSON.stringify(part) })).status).toBe(201)
      }
      const file = await (await call('GET', `/v1/workflows/order-intake/tests/export?format=${format}`)).text()
      await db.query('delete from test_cases')
      const back = await call('POST', '/v1/workflows/order-intake/tests/import', { format, text: file })
      expect(await back.json()).toMatchObject({ imported: 1010 })
      expect(back.status).toBe(201)
    }, 300_000)
  }
})
