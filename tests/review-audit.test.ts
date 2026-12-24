import { describe, it, expect, afterEach } from 'vitest'
import { z } from 'zod'
import { createApp, type Platform } from '@ap/control-api'
import { defineComponent, library } from '@ap/components'
import { T, deploy, miniPlatform } from './helpers.ts'

const textTrigger = defineComponent({ kind: 'trigger', name: 'triggers/text', config: z.object({}), input: z.object({ text: z.string() }), output: z.object({ text: z.string() }), async run({ input }) { return input } })

const WF = `
workflow: approvals
nodes:
  start: { use: triggers/text }
  desk: { use: reviews/person, config: { question: Check this order }, in: { data: $.trigger } }
edges:
  - start -> desk
`

let p: Platform | undefined
afterEach(async () => {
  await p?.close()
  p = undefined
})

describe('audit of review answers', () => {
  it('writes one row for the answer that counted, with field names and no values', async () => {
    p = await miniPlatform([...library, textTrigger])
    await deploy(p, WF)
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'approvals', input: { text: 'order' }, triggerKind: 'api' })
    await p.engine.process(T, runId)
    const review = (await p.services.runs.get(T, runId))!.reviews[0]
    const app = createApp(p, { apiKey: 'svc-key' })
    const headers = { authorization: 'Bearer svc-key', 'x-tenant-id': T, 'x-role': 'agency-owner', 'x-actor': 'ann', 'content-type': 'application/json' }
    const answer = () => app.request(`/v1/reviews/${review.id}/answer`, { method: 'POST', headers, body: JSON.stringify({ decision: 'approved', changes: { text: 'secret value' }, comment: 'private words' }) })
    expect((await answer()).status).toBe(200)
    expect((await answer()).status).toBe(200)
    const audit = (await (await app.request('/v1/audit', { headers })).json()) as any[]
    const rows = audit.filter((a) => a.action === 'review.answered')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actor: 'ann', target: review.id, detail: { decision: 'approved', via: 'console', runId, changed: ['text'] } })
    expect(JSON.stringify(rows[0])).not.toMatch(/secret value|private words/)
  })
})
