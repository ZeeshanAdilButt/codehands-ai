import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, type Platform } from '@ap/control-api'
import { causeOf } from '@ap/services'
import { T } from './helpers.ts'
import { IMPROVED_PROMPT, review, runMsg, triagePlatform } from './quality-helpers.ts'

let p: Platform
let app: ReturnType<typeof createApp>
const ids: Record<string, string> = {}
const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { authorization: 'Bearer k', 'x-tenant-id': T, 'x-role': 'owner', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

beforeAll(async () => {
  p = await triagePlatform()
  app = createApp(p, { apiKey: 'k' })
  ids.a = await runMsg(p, 'refund please', 'acme')
  ids.b = await runMsg(p, 'hello there', 'globex')
  ids.c = await runMsg(p, 'EXPLODE 4411', 'acme')
  ids.d = await runMsg(p, 'EXPLODE 9', 'globex')
  ids.e = await runMsg(p, 'TIMEOUT now', 'acme')
}, 120000)
afterAll(() => p.close())

describe('the Runs screen list', () => {
  it('pages, counts per status and gives the filter choices', async () => {
    const r = await call('GET', '/v1/run-list?limit=2')
    expect(r.status).toBe(200)
    expect(r.body.items).toHaveLength(2)
    expect(r.body.total).toBe(5)
    expect(r.body.counts).toMatchObject({ finished: 2, failed: 3 })
    expect(r.body.workflows).toEqual([{ value: 'triage', runs: 5 }])
    expect(r.body.customers.map((x: any) => x.value).sort()).toEqual(['acme', 'globex'])
    const next = await call('GET', '/v1/run-list?limit=2&offset=2')
    expect(next.body.items.map((x: any) => x.id)).not.toContain(r.body.items[0].id)
    expect(next.body.total).toBe(5)
  })

  it('answers 400, not 500, to a limit or an offset that is not a number', async () => {
    for (const bad of ['limit=abc', 'offset=x', 'limit=1e999', 'offset=NaN']) {
      const r = await call('GET', `/v1/run-list?${bad}`)
      expect([bad, r.status]).toEqual([bad, 400])
      expect(r.body.error).toMatch(/must be a number/)
    }
    // a number that is out of range is still clamped, as before
    expect((await call('GET', '/v1/run-list?limit=0&offset=-3')).status).toBe(200)
    expect((await call('GET', '/v1/run-list?limit=999')).body.items.length).toBe(5)
  })

  it('answers 400, not 500, to an alerts limit that is not a number, and keeps it between 1 and 500', async () => {
    const bad = await call('GET', '/v1/alerts?limit=abc')
    expect(bad.status).toBe(400)
    expect(bad.body.error).toMatch(/limit must be a number/)
    for (const limit of ['0', '-4', '100000']) expect([limit, (await call('GET', `/v1/alerts?limit=${limit}`)).status]).toEqual([limit, 200])
  })

  it('answers 400, not 500, to a canary comparison with a date that is not a date', async () => {
    const bad = await call('GET', '/v1/monitoring/triage/compare?since=garbage')
    expect(bad.status).toBe(400)
    expect(bad.body.error).toMatch(/since must be a date/)
    expect((await call('GET', '/v1/monitoring/triage/compare?since=2020-01-01')).status).toBe(200)
  })

  it('filters by status (several at once), customer, trigger and words, and counts ignore the status filter', async () => {
    const failed = await call('GET', '/v1/run-list?status=failed')
    expect(failed.body.items).toHaveLength(3)
    expect(failed.body.total).toBe(3)
    expect(failed.body.counts).toMatchObject({ finished: 2, failed: 3 })
    expect((await call('GET', '/v1/run-list?status=failed,finished')).body.total).toBe(5)
    const acme = await call('GET', '/v1/run-list?customer=acme')
    expect(acme.body.total).toBe(3)
    expect((await call('GET', '/v1/run-list?trigger=api')).body.total).toBe(5)
    expect((await call('GET', '/v1/run-list?trigger=email')).body.total).toBe(0)
    const q = await call('GET', '/v1/run-list?q=upstream')
    expect(q.body.items.map((x: any) => x.id)).toEqual([ids.e])
    expect((await call('GET', `/v1/run-list?q=${ids.a.slice(-8)}`)).body.total).toBe(1)
    expect((await call('GET', '/v1/run-list?q=%25')).body.total).toBe(0) // a percent sign is a character, not a wildcard
  })

  it('filters by date and refuses a bad date or sort', async () => {
    const future = new Date(Date.now() + 86400_000).toISOString()
    expect((await call('GET', `/v1/run-list?from=${encodeURIComponent(future)}`)).body.total).toBe(0)
    expect((await call('GET', `/v1/run-list?to=${encodeURIComponent(future)}`)).body.total).toBe(5)
    expect((await call('GET', '/v1/run-list?from=yesterday-ish')).status).toBe(400)
    expect((await call('GET', '/v1/run-list?sort=random')).status).toBe(400)
  })

  it('says where a run stopped and how long it took', async () => {
    const r = await call('GET', '/v1/run-list?status=failed')
    const item = r.body.items.find((x: any) => x.id === ids.c)
    expect(item).toMatchObject({ status: 'failed', stoppedAt: 'sort', customer: 'acme', trigger: 'api' })
    expect(typeof item.durationMs).toBe('number')
    expect(item.boxes).toBeGreaterThanOrEqual(1)
    const ok = (await call('GET', '/v1/run-list?status=finished')).body.items[0]
    expect(ok.stoppedAt).toBeNull()
  })

  it('groups failures by cause, with ids and numbers taken out', async () => {
    const r = await call('GET', '/v1/run-list')
    const boom = r.body.causes.find((x: any) => /cannot read message/.test(x.cause))
    expect(boom).toMatchObject({ count: 2, nodeId: 'sort' })
    expect(boom.runIds).toHaveLength(2)
    expect(r.body.causes.find((x: any) => /timeout/.test(x.cause))).toMatchObject({ count: 1 })
    expect(r.body.causes[0].count).toBeGreaterThanOrEqual(r.body.causes[1].count)
    expect(causeOf('box "sort" failed: order 4411 not found')).toBe(causeOf('box "sort" failed: order 9 not found'))
    expect(causeOf(null)).toBe('No reason recorded')
  })

  it('sorts by cost and by oldest', async () => {
    const oldest = (await call('GET', '/v1/run-list?sort=oldest')).body.items
    expect(oldest[0].id).toBe(ids.a)
    expect((await call('GET', '/v1/run-list?sort=cost&limit=1')).status).toBe(200)
    expect((await call('GET', '/v1/run-list?sort=duration&limit=1')).status).toBe(200)
  })

  it('shows the box a waiting run is held at, and since when', async () => {
    const r = await runMsg(p, 'needs a person', 'acme')
    await p.root.forTenant(T).query(`update runs set status = 'waiting' where id = $1`, [r])
    await review(p, r, null, { node: 'desk', askedAt: new Date(Date.now() - 3600_000) })
    const w = (await call('GET', '/v1/run-list?status=waiting')).body.items[0]
    expect(w).toMatchObject({ id: r, stoppedAt: 'desk' })
    expect(Date.now() - new Date(w.waitingSince).getTime()).toBeGreaterThan(3500_000)
    await p.root.forTenant(T).query(`delete from reviews where run_id = $1`, [r])
    await p.root.forTenant(T).query(`delete from runs where id = $1`, [r])
  })
})

describe('one run in full', () => {
  it('carries the prompt texts its boxes used and the runs made from it', async () => {
    const run = (await call('GET', `/v1/runs/${ids.a}`)).body
    expect(run.run.startedAt).toBeTruthy()
    const sort = run.nodes.find((n: any) => n.nodeId === 'sort')
    expect(sort.promptVersions).toHaveLength(1)
    expect(run.prompts).toEqual([expect.objectContaining({ id: sort.promptVersions[0], key: 'sort.main', text: expect.stringContaining('Classify the message') })])
    expect(run.replays).toEqual([])
    const rep = await call('POST', `/v1/runs/${ids.a}/replay`, { promptTexts: { 'sort.main': IMPROVED_PROMPT } })
    expect(rep.status).toBe(200)
    const again = (await call('GET', `/v1/runs/${ids.a}`)).body
    expect(again.replays).toEqual([expect.objectContaining({ id: rep.body.runId, mode: expect.any(String) })])
    expect((await call('GET', `/v1/runs/${rep.body.runId}`)).body.run.parentRunId).toBe(ids.a)
  })
})

describe('the review queue', () => {
  it('gives the person the run input and the history of answers with reuse', async () => {
    const r = await runMsg(p, 'chargeback, third time', 'globex')
    await review(p, r, { decision: 'approved', changes: { label: 'refund' } }, { node: 'sort' })
    await p.root.forTenant(T).query(`insert into feedback (id, tenant_id, review_id, run_id, node_id, before, after, used_later) select 'fb_x', $1, id, run_id, node_id, '{"label":"other"}'::jsonb, '{"label":"refund"}'::jsonb, 2 from reviews where run_id = $2`, [T, r])
    const memory = await p.services.memory.propose(T, { scope: 'workflow', scopeRef: 'triage', text: 'A chargeback is a refund.', sourceRunId: r })
    await p.services.memory.approve(T, memory, 'dana')
    await p.root.forTenant(T).query(`update memories set uses = 4 where id = $1`, [memory])
    const h = (await call('GET', '/v1/reviews/history')).body
    const mine = h.find((x: any) => x.runId === r)
    expect(mine).toMatchObject({ decision: 'approved', corrected: true, changes: { label: 'refund' }, customer: 'globex', source: { text: 'chargeback, third time' }, reuse: { usedLater: 2, memoriesMade: 1, memoriesApproved: 1, memoryUses: 4 } })
    expect(mine.waitedMs).toBeGreaterThanOrEqual(0)
    expect((await call('GET', '/v1/reviews/history?workflow=nothing')).body).toEqual([])
    expect((await call('GET', '/v1/reviews/nope')).status).toBe(404) // history did not swallow the id route
  })

  it('open reviews carry the source of the run', async () => {
    const r = await runMsg(p, 'please check me', 'acme')
    await review(p, r, null, { node: 'sort' })
    const open = (await call('GET', '/v1/reviews')).body.find((x: any) => x.runId === r)
    expect(open).toMatchObject({ customer: 'acme', trigger: 'api', source: { text: 'please check me' } })
    expect(typeof open.correctionsBefore).toBe('number')
  })
})

describe('tests in one call', () => {
  it('cases, bundles and the newest result of each case on each bundle', async () => {
    const base = (await p.services.deployments.labels(T, 'triage')).live.bundleId
    await p.services.tests.createCaseFromRun(T, ids.a, { name: 'plain refund', tags: ['refund'] })
    await p.services.tests.createCaseFromRun(T, ids.b, { name: 'greeting' })
    await call('POST', `/v1/workflows/triage/bundles/${base}/score`)
    const v = await p.services.prompts.addVersion(T, 'sort.main', IMPROVED_PROMPT)
    const next = await p.services.deployments.retune(T, base, { prompts: { 'sort.main': v.id } })
    await call('POST', `/v1/workflows/triage/bundles/${next.id}/score`)
    const m = (await call('GET', '/v1/workflows/triage/test-matrix')).body
    // two cases saved in the same millisecond stand in the order of their random ids, so they are found by name
    expect(m.cases.map((c: any) => c.name).sort()).toEqual(['greeting', 'plain refund'])
    const refund = m.cases.find((c: any) => c.name === 'plain refund')
    expect(refund).toMatchObject({ tags: ['refund'], expected: expect.anything(), input: { text: 'refund please' } })
    expect(m.bundles[0].id).toBe(next.id)
    expect(m.bundles.find((b: any) => b.id === base).labels).toContain('live')
    expect(Object.keys(m.results[base])).toHaveLength(2)
    expect(m.results[base][refund.id]).toMatchObject({ score: 1, misses: [], status: 'finished' })
    expect((await call('GET', '/v1/workflows/triage/test-matrix?bundles=1')).body.bundles).toHaveLength(1)
    expect((await call('GET', '/v1/workflows/none/test-matrix')).body).toEqual({ cases: [], bundles: [], results: {} })
  })
})

describe('memory with its source', () => {
  it('lists who proposed and approved, the source run, the dates, and filters by scope and words', async () => {
    const id = await p.services.memory.propose(T, { scope: 'customer', scopeRef: 'acme', text: 'Acme writes boxes of 10', by: 'sam', sourceRunId: ids.a })
    const all = (await call('GET', '/v1/memories')).body
    expect(all.find((m: any) => m.id === id)).toMatchObject({ status: 'proposed', proposedBy: 'sam', sourceRunId: ids.a, approvedBy: null, validTo: null })
    expect((await call('GET', '/v1/memories?scope=customer')).body.map((m: any) => m.id)).toContain(id)
    expect((await call('GET', '/v1/memories?scope=global')).body.map((m: any) => m.id)).not.toContain(id)
    expect((await call('GET', '/v1/memories?q=boxes')).body.map((m: any) => m.id)).toEqual([id])
    expect((await call('GET', '/v1/memories?q=acme')).body.map((m: any) => m.id)).toContain(id) // the scope name is searched too
    await p.services.memory.approve(T, id, 'dana')
    await call('POST', `/v1/memories/${id}/retire`)
    expect((await call('GET', '/v1/memories?status=retired')).body.find((m: any) => m.id === id)).toMatchObject({ approvedBy: expect.any(String), validTo: expect.any(String) })
  })
})
