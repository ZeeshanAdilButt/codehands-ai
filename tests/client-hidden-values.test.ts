import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { MemoryMailer } from '@ap/adapters'
import { z } from 'zod'
import { exit, parseWorkflowYaml } from '@ap/core'
import { defineComponent } from '@ap/components'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import { basicLib } from './helpers.ts'

const T = 'demo-shop'
const PW = 'correct horse battery'
const PERSON = { email: 'buyer1@shop.example', phone: '+1 415 555 0100', contactName: 'Jane Doe' }
const HIDDEN = { email: '[REDACTED_EMAIL]', phone: '[REDACTED_PHONE]', contactName: '[REDACTED_NAME]' }

const ask = defineComponent({
  kind: 'review',
  name: 'reviews/ask',
  config: z.object({}),
  ports: ['approve', 'reject'],
  input: z.object({}),
  output: z.object({}),
  async run({ ctx }) {
    return exit((await ctx.askHuman({ question: 'ok?', options: ['approve', 'reject'], data: PERSON })).decision, {})
  },
})

let p: Platform
let app: ReturnType<typeof createApp>
let staff: string

const call = async (path: string, body?: unknown) => {
  const r = await app.request(path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${staff}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return { status: r.status, body: (await r.json()) as any }
}

beforeAll(async () => {
  p = await createPlatform({ accountCost: { N: 16, r: 8, p: 1 }, mailer: new MemoryMailer(), components: [...basicLib, ask] })
  await p.services.admin.ensureTenant(T)
  const ir = parseWorkflowYaml('workflow: asks\nnodes:\n  start: { use: triggers/manual }\n  r: { use: reviews/ask }\nedges:\n  - start -> r\n')
  const bundle = await p.services.deployments.createBundle(T, { workflow: 'asks', ir })
  await p.services.deployments.setLabel(T, 'asks', 'live', bundle.id)
  await p.services.ingress.api(T, 'asks', {})
  await p.worker.drain()
  await p.accounts.createUser({ email: 'dana@demo.test', password: PW, role: 'client-staff', tenantId: T })
  staff = (await p.accounts.login('dana@demo.test', PW)).token
  app = createApp(p, { apiKey: 'k' })
})
afterAll(() => p.close())

describe('hidden values on the client run page', () => {
  it('gives the person who has to decide what the review list gives them, and markers once it is answered', async () => {
    const [open] = (await call('/v1/reviews')).body
    expect(open.data).toEqual(PERSON)
    const shown = async () => (await call(`/v1/client/runs/${open.runId}`)).body.reviews[0]
    expect((await shown()).data).toEqual(PERSON)
    expect((await call(`/v1/reviews/${open.id}/answer`, { decision: 'approve' })).status).toBeLessThan(300)
    await p.worker.drain()
    expect((await shown()).data).toEqual(HIDDEN)
  })
})
