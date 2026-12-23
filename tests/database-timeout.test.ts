import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server, type Socket } from 'node:net'
import { createPgDatabase } from '@ap/adapters'

/** Accepts the connection and then says nothing, like a database behind a broken proxy. */
let server: Server
const open: Socket[] = []
let url: string

beforeAll(async () => {
  server = createServer((s) => void open.push(s))
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  url = `postgres://someone:hunter2-not-for-logs@127.0.0.1:${(server.address() as { port: number }).port}/app`
})
afterAll(() => {
  for (const s of open) s.destroy()
  server.close()
})

describe('a database that never answers', () => {
  it('fails after the connect timeout and says so, for a query and for a transaction', async () => {
    const db = createPgDatabase(url, { connectTimeoutMs: 500 })
    // started one at a time: a promise nobody is waiting on yet must not fail
    for (const attempt of [() => db.query('select 1'), () => db.transaction(async () => 1)]) {
      const error = await attempt().then(() => undefined, (e: Error) => e)
      expect(error?.message).toMatch(/database did not answer within 0.5 s/)
      expect(error?.message).not.toContain('hunter2')
    }
    await db.close()
  })
})
