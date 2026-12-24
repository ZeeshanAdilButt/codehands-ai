import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, type Platform } from '@ap/control-api'
import { T } from './helpers.ts'
import { triagePlatform } from './quality-helpers.ts'

/** The hosted server has no builder routes, so the picture of a workflow has to come from the control API. */
let p: Platform
beforeAll(async () => {
  p = await triagePlatform()
}, 120000)
afterAll(() => p.close())

const get = async (path: string) => {
  const res = await createApp(p, { apiKey: 'k' }).request(path, { headers: { authorization: 'Bearer k', 'x-tenant-id': T, 'x-role': 'owner' } })
  return { status: res.status, body: await res.json() as any }
}

describe('the workflow picture', () => {
  it('is drawn for a label, and for one deployment by its id', async () => {
    const byLabel = await get('/v1/workflows/triage/graph?label=live')
    expect(byLabel.status).toBe(200)
    expect(byLabel.body.graph.nodes.length).toBe(Object.keys(byLabel.body.ir.nodes).length)
    expect(byLabel.body.graph.edges.length).toBeGreaterThan(0)
    expect(byLabel.body.check.errors).toEqual([])
    const byId = await get(`/v1/workflows/triage/graph?bundle=${byLabel.body.bundleId}`)
    expect(byId.body.graph).toEqual(byLabel.body.graph)
  })
  it('says when there is no such workflow or deployment', async () => {
    expect((await get('/v1/workflows/nothing/graph')).status).toBe(404)
    expect((await get('/v1/workflows/triage/graph?bundle=nothing')).status).toBe(404)
  })
})
