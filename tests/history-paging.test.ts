import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, type Platform } from '@ap/control-api'
import { T } from './helpers.ts'
import { review, runMsg, triagePlatform } from './quality-helpers.ts'

/** Every record can be reached again: the history lists page with limit and offset, and Answered filters on the server. */
let p: Platform
const runs: string[] = []
const get = async (path: string, role = 'owner') => {
  const res = await createApp(p, { apiKey: 'k' }).request(path, { headers: { authorization: 'Bearer k', 'x-tenant-id': T, 'x-role': role } })
  return { status: res.status, body: (await res.json()) as any[] }
}
const walk = async (path: string) => {
  const seen: any[] = []
  for (let offset = 0; ; offset += 2) {
    const { body } = await get(`${path}${path.includes('?') ? '&' : '?'}limit=2&offset=${offset}`)
    seen.push(...body)
    if (body.length < 2) return seen
  }
}

beforeAll(async () => {
  p = await triagePlatform()
  for (let i = 0; i < 5; i++) runs.push(await runMsg(p, `refund ${i}`, 'acme'))
  await review(p, runs[0], { decision: 'approved', changes: { label: 'other' } })
  await review(p, runs[1], { decision: 'rejected' })
  for (const r of runs.slice(2)) await review(p, r, { decision: 'approved', changes: null as never })
  for (let i = 0; i < 5; i++) await p.services.admin.writeAudit(T, 'dana', `did.${i}`)
}, 120000)
afterAll(() => p.close())

describe('paging through older records', () => {
  it('reaches every client run', async () => {
    const all = await walk('/v1/client/runs')
    expect(new Set(all.map((r) => r.id))).toEqual(new Set(runs))
    expect(all).toHaveLength(5)
  })
  it('reaches every audit entry', async () => {
    const first = await get('/v1/audit?limit=2')
    expect(first.body).toHaveLength(2)
    const all = await walk('/v1/audit')
    expect(all.filter((a) => a.action.startsWith('did.')).map((a) => a.action)).toEqual(['did.4', 'did.3', 'did.2', 'did.1', 'did.0'])
  })
  it('reaches every answered review, and filters corrected and rejected on the server', async () => {
    expect(await walk('/v1/reviews/history')).toHaveLength(5)
    expect((await get('/v1/reviews/history?limit=2&show=corrected')).body.map((r) => r.runId)).toEqual([runs[0]])
    expect((await get('/v1/reviews/history?limit=2&show=rejected')).body.map((r) => r.runId)).toEqual([runs[1]])
    expect((await get('/v1/reviews/history?show=nonsense')).status).toBe(400)
    // a client role gets the same filter, without the reviews of test runs
    await p.root.forTenant(T).query(`update runs set mode = 'test' where id = $1`, [runs[1]])
    const client = async (show: string) => (await get(`/v1/reviews/history?show=${show}`, 'client-staff')).body.map((r) => r.runId)
    expect(await client('corrected')).toEqual([runs[0]])
    expect(await client('rejected')).toEqual([])
    await p.root.forTenant(T).query(`update runs set mode = 'live' where id = $1`, [runs[1]])
  })
  it('reaches older feedback', async () => {
    for (let i = 0; i < 3; i++) await p.root.forTenant(T).query(`insert into feedback (id, tenant_id, review_id, run_id, node_id, before, after) values ($1,$2,$3,$4,'sort','{}'::jsonb,'{}'::jsonb)`, [`fb_${i}`, T, `rv_${i}`, runs[i]])
    expect(new Set((await walk('/v1/feedback')).map((f) => f.id)).size).toBe(3)
  })
})
