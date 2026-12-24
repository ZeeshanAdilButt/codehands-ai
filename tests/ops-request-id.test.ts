import { describe, it, expect, afterEach } from 'vitest'
import { createLogger } from '@ap/adapters'
import { createApp, type Platform } from '@ap/control-api'
import { T, deploy, double, manual, miniPlatform } from './helpers.ts'

const WF = `
workflow: doubled
nodes:
  start: { use: triggers/manual }
  twice: { use: code/double, in: { n: $.trigger.n } }
edges:
  - start -> twice
`
const headers = { authorization: 'Bearer svc-key', 'x-tenant-id': T, 'x-role': 'agency-owner', 'content-type': 'application/json' }

const lines: string[] = []
const log = createLogger({ write: (l) => lines.push(l) })
const read = () => lines.map((l) => JSON.parse(l))

let p: Platform | undefined
afterEach(async () => {
  lines.length = 0
  await p?.close()
  p = undefined
})

async function setup() {
  p = await miniPlatform([manual, double], { log })
  await deploy(p, WF)
  return { p, app: createApp(p, { apiKey: 'svc-key' }) }
}

describe('request id', () => {
  it('joins an API call to the run and the job that did it', async () => {
    const { p, app } = await setup()
    const res = await app.request('/v1/workflows/doubled/runs', { method: 'POST', headers, body: JSON.stringify({ input: { n: 2 } }) })
    const { runId } = (await res.json()) as { runId: string }
    const id = res.headers.get('x-request-id')!
    expect(id).toMatch(/^req_/)
    await p.worker.tick()
    expect(read().find((l) => l.event === 'request')).toMatchObject({ requestId: id, run: runId, route: 'POST /v1/workflows/:name/runs', status: 202 })
    expect(read().find((l) => l.event === 'run accepted')).toMatchObject({ requestId: id, run: runId })
    expect(read().find((l) => l.event === 'run job started')).toMatchObject({ run: runId, workspace: T, type: 'start', attempt: 1 })
    expect(read().find((l) => l.event === 'run job finished')).toMatchObject({ run: runId, status: 'finished' })
    const job = read().find((l) => l.event === 'run job started').job
    expect(read().find((l) => l.event === 'run job finished').job).toBe(job)
  })

  it('a read that succeeds is not logged, and the path of a call is never', async () => {
    const { app } = await setup()
    await app.request('/v1/runs?token=abc123def', { headers })
    expect(read()).toEqual([])
    await app.request('/v1/auth/invitations/jfi_not-a-real-invitation')
    expect(read()[0]).toMatchObject({ event: 'request', route: 'GET /v1/auth/invitations/:token' })
    expect(lines.join()).not.toContain('not-a-real-invitation')
    await app.request('/healthz')
    expect(read()).toHaveLength(1)
  })

  it('leaves the id a sender gave alone: the same webhook body twice is one run', async () => {
    const { p, app } = await setup()
    await p.services.ingress.defineSource(T, { name: 'hook', kind: 'webhook', workflow: 'doubled' })
    const send = () => app.request('/v1/ingress/hook', { method: 'POST', headers, body: JSON.stringify({ n: 1 }) }).then((r) => r.json() as Promise<{ runId: string }>)
    expect((await send()).runId).toBe((await send()).runId)
  })

  it('a request that breaks tells the caller the id that is in the log', async () => {
    const { p, app } = await setup()
    p.services.runs.get = async () => {
      throw new Error('disk is full')
    }
    const res = await app.request('/v1/runs/run_42', { headers })
    const body = (await res.json()) as { error: string; requestId: string }
    expect(body.requestId).toBe(res.headers.get('x-request-id'))
    expect(read()).toEqual([expect.objectContaining({ event: 'request failed', requestId: body.requestId, run: 'run_42' })])
  })
})
