import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@ap/ai-providers'
import { COMPONENT_TS, SCRIPT_REPLIES } from '../../../packages/builder/test/fixture.ts'
import { createConsoleApp, createConsoleContext, type ConsoleContext } from '../src/index.ts'

/** A build whose checks fail is accepted only with a reason, which stays on the build record. */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const T = 'demo-shop'
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let token = ''
let buildId = ''

const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': T, authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const GET = (p: string) => call('GET', p)
const POST = (p: string, b: unknown = {}) => call('POST', p, b)
const written = (p: string) => join(scratch, 'clients', T, 'demo-orders', p)

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'ag-'))
  // the box loads and runs, but does not type check, and the build also wrote outside the box
  const scripted = new ScriptedProvider([...SCRIPT_REPLIES, { files: [
    { path: 'components/code/summarise-order/component.ts', content: COMPONENT_TS + "export const wrong: number = 'text'\n" },
    { path: 'stray.md', content: 'outside the box\n' },
  ], notes: 'Wrote the summary component.' }])
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH }, extraProviders: [scripted] })
  app = createConsoleApp(c)
  await c.p.accounts.createUser({ email: 'owner@test.local', password: 'a long test passphrase', role: 'agency-owner' })
  token = (await c.p.accounts.login('owner@test.local', 'a long test passphrase')).token

  const first = await POST('/api/interviews', { client: 'Demo Orders', provider: 'scripted', blueprint: 'none', text: 'Orders come in by email and we put them into our ERP.' })
  const id = first.body.interview.id
  await POST(`/api/interviews/${id}/turn`, { provider: 'scripted', answers: [{ questionId: 'q1', text: 'An ERP we read, and write orders to' }, { questionId: 'q2', text: 'Safe when all products exist and the total is under 10000' }] })
  await POST(`/api/interviews/${id}/turn`, { provider: 'scripted', answers: [{ questionId: 'q3', text: 'Stop and retry' }] })
  await POST(`/api/interviews/${id}/generate`)
  buildId = (await POST('/api/clients/demo-orders/builds', { provider: 'scripted', boxes: 'all', repairs: 0 })).body.id
  await c.buildsFor(T).idle()
}, 240000)
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('accepting a build with failed checks', () => {
  it('was built with the number of extra attempts the request asked for, which is 0 to 3', async () => {
    const rec = (await GET(`/api/builds/${buildId}`)).body
    expect([rec.repairs, rec.attempts.length]).toEqual([0, 1])
    for (const repairs of [4, -1, 1.5, '2']) expect((await POST('/api/clients/demo-orders/builds', { provider: 'scripted', repairs })).status).toBe(400)
  })

  it('is refused without a reason, and nothing is copied', async () => {
    for (const body of [{}, { reason: '' }, { reason: '   ' }]) {
      const r = await POST(`/api/builds/${buildId}/accept`, body)
      expect(r.status).toBe(409)
      expect(r.body.error).toMatch(/Type check.*reason/)
    }
    expect((await POST(`/api/builds/${buildId}/accept`, { reason: 7 })).status).toBe(400)
    expect((await POST(`/api/builds/${buildId}/accept`, { reason: 'x'.repeat(2001) })).status).toBe(400)
    expect(existsSync(written('components/code/summarise-order/component.ts'))).toBe(false)
    expect((await GET(`/api/builds/${buildId}`)).body.status).toBe('review')
  })

  it('is allowed with a reason, which is kept with the failed checks and who gave it', async () => {
    const r = await POST(`/api/builds/${buildId}/accept`, { reason: 'The type error is in an export nothing uses.' })
    expect([r.status, r.body.error]).toEqual([200, undefined])
    const rec = (await GET(`/api/builds/${buildId}`)).body
    expect(rec.status).toBe('accepted')
    expect(rec.override).toMatchObject({ reason: 'The type error is in an export nothing uses.', by: expect.stringContaining('owner@test.local') })
    expect(rec.override.failed.map((k: any) => k.name)).toEqual(['Stayed inside the boxes', 'Type check'])
    expect(readFileSync(written('components/code/summarise-order/component.ts'), 'utf8')).toContain('wrong: number')
    expect(existsSync(written('stray.md'))).toBe(false)
  })
})
