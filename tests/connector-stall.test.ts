import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createRestHttp } from '@ap/connectors'

/** A system that sends headers and then stops does not hold a request past its time limit. */

let server: Server
let base: string
beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write('{')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => {
  server.closeAllConnections()
  server.close()
})

describe('a stalled answer', () => {
  it('ends at the time limit and says the system did not answer', async () => {
    const http = createRestHttp({ baseUrl: base, timeoutMs: 300 })
    await expect(http.request({ method: 'GET', url: '/x' })).rejects.toThrow(/timed out: GET \/x.*did not answer/)
  }, 10_000)

  it('covers the token request too', async () => {
    const http = createRestHttp({ baseUrl: base, timeoutMs: 300, auth: { type: 'oauth2_client_credentials', tokenUrl: `${base}/token`, clientId: 'c', clientSecret: 's' } })
    await expect(http.request({ method: 'GET', url: '/x' })).rejects.toThrow(/did not answer/)
  }, 10_000)
})
