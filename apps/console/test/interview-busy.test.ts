import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@ap/ai-providers'
import { SCRIPT_REPLIES } from '../../../packages/builder/test/fixture.ts'
import { createConsoleApp, createConsoleContext, type ConsoleContext } from '../src/index.ts'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'ch-busy-'))
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let token = ''
/** While set, the provider does not answer. */
let hold: Promise<void> | undefined

const provider = new ScriptedProvider(async ({ call }) => {
  await hold
  return SCRIPT_REPLIES[Math.min(call, SCRIPT_REPLIES.length - 1)] as any
})
const send = async (method: string, path: string, body?: unknown) => {
  const r = await app.request(path, { method, headers: { authorization: `Bearer ${token}`, 'x-tenant-id': c.tenant, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: r.status, body: (await r.json()) as any }
}

beforeAll(async () => {
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH }, extraProviders: [provider] })
  app = createConsoleApp(c)
  await c.p.accounts.createUser({ email: 'o@t.local', password: 'a long test passphrase', role: 'agency-owner' })
  token = ((await c.p.accounts.login('o@t.local', 'a long test passphrase')) as any).token
})
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('while Ask AI is thinking', () => {
  it('refuses a lock, a generate and a delete, which the answer would undo', async () => {
    const id = (await send('POST', '/api/interviews', { client: 'Demo Orders', provider: 'scripted', blueprint: 'none', text: 'Orders come in by email and we put them into our ERP.' })).body.interview.id
    const box = c.interviews.get(id)!.spec.steps[0].id
    let answer!: () => void
    hold = new Promise((r) => (answer = r))
    const turn = send('POST', `/api/interviews/${id}/turn`, { provider: 'scripted', text: 'We stop and retry.' })
    await new Promise((r) => setTimeout(r, 300))

    expect((await send('PUT', `/api/interviews/${id}/lock`, { box, locked: true })).status).toBe(409)
    expect((await send('POST', `/api/interviews/${id}/generate`, {})).status).toBe(409)
    expect((await send('DELETE', `/api/interviews/${id}`)).status).toBe(409)

    answer()
    hold = undefined
    expect((await turn).status).toBe(200)
    expect((await send('DELETE', `/api/interviews/${id}`)).status).toBe(200)
  })
})
