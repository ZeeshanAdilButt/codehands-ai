import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, type Platform } from '@ap/control-api'
import { basicLib, deploy, miniPlatform } from './helpers.ts'

const WF = `
workflow: double-it
nodes:
  start: { use: triggers/manual }
  twice: { use: code/double, in: { n: $.trigger.n } }
edges:
  - start -> twice
`
let p: Platform

beforeAll(async () => {
  p = await miniPlatform(basicLib)
  await deploy(p, WF)
})
afterAll(() => p.close())

describe('the run page stays a bounded size', () => {
  it('gets the newest 2,000 events in order, with how many there are in all', async () => {
    const app = createApp(p, { apiKey: 'k-test' })
    const headers = { authorization: 'Bearer k-test', 'x-tenant-id': 't1', 'x-role': 'agency-owner' }
    const { runId } = await p.services.ingress.accept({ tenantId: 't1', workflow: 'double-it', kind: 'api', payload: { n: 2 }, dedupeKey: 'one' })
    await p.root.query(`insert into events (tenant_id, run_id, seq, type, ts, data) select 't1', $1, g, 'call.tool', now(), '{}'::jsonb from generate_series(1001, 3500) g`, [runId])
    const total = Number((await p.root.query<{ n: number }>('select count(*)::int as n from events where run_id = $1', [runId]))[0]!.n)
    expect(total).toBeGreaterThan(2000)

    const page = (await (await app.request(`/v1/runs/${runId}`, { headers })).json()) as { events: { seq: number }[]; eventsTotal: number }
    expect(page.eventsTotal).toBe(total)
    expect(page.events).toHaveLength(2000)
    expect(page.events.at(-1)!.seq).toBe(3500)
    expect(page.events[0]!.seq).toBe(1501)

    // what reads the run for itself (scoring, comparing) still gets every event
    expect((await p.services.runs.get('t1', runId))!.events).toHaveLength(total)
  })
})
