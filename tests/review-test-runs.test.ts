import { describe, it, expect, afterAll } from 'vitest'
import { z } from 'zod'
import { createApp, type Platform } from '@ap/control-api'
import { defineComponent, library } from '@ap/components'
import { T, deploy, miniPlatform } from './helpers.ts'

const PW = 'correct horse battery'
const textTrigger = defineComponent({ kind: 'trigger', name: 'triggers/text', config: z.object({}), input: z.object({ text: z.string() }), output: z.object({ text: z.string() }), async run({ input }) { return input } })
const WF = `
workflow: approvals
nodes:
  start: { use: triggers/text }
  desk: { use: reviews/person, config: { question: Check this order }, in: { data: $.trigger } }
edges:
  - start -> desk
`
let p: Platform
afterAll(() => p?.close())

describe('a review of a test run', () => {
  it('is not there for client people, also by its id, and stays open for the agency', async () => {
    p = await miniPlatform([...library, textTrigger], { accountCost: { N: 16, r: 8, p: 1 } })
    await deploy(p, WF)
    const app = createApp(p)
    const token = async (email: string, role: 'agency-builder' | 'client-staff' | 'client-admin') => {
      await p.accounts.createUser({ email, password: PW, role, tenantId: role === 'agency-builder' ? undefined : T })
      return (await p.accounts.login(email, PW)).token
    }
    const call = (auth: string, method: string, path: string, body?: unknown) =>
      app.request(path, { method, headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json', 'x-tenant-id': T }, body: body === undefined ? undefined : JSON.stringify(body) })
    const staff = await token('staff@acme.test', 'client-staff')
    const admin = await token('admin@acme.test', 'client-admin')
    const builder = await token('builder@agency.test', 'agency-builder')
    const ask = async (mode: 'test' | 'live') => {
      const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'approvals', input: { text: 'write to kim@private.example' }, triggerKind: 'api', mode })
      await p.engine.process(T, runId)
      return (await p.services.runs.get(T, runId))!.reviews[0].id as string
    }

    const test = await ask('test')
    for (const who of [staff, admin]) {
      const read = await call(who, 'GET', `/v1/reviews/${test}`)
      expect(read.status).toBe(404)
      expect(await read.text()).not.toContain('kim@private.example')
      expect((await call(who, 'POST', `/v1/reviews/${test}/answer`, { decision: 'approved' })).status).toBe(404)
    }
    expect((await p.services.runs.review(T, test)).status).toBe('asked')
    expect((await call(builder, 'GET', `/v1/reviews/${test}`)).status).toBe(200)
    expect((await call(builder, 'POST', `/v1/reviews/${test}/answer`, { decision: 'approved' })).status).toBe(200)

    const live = await ask('live')
    expect((await call(staff, 'GET', `/v1/reviews/${live}`)).status).toBe(200)
    expect((await call(staff, 'POST', `/v1/reviews/${live}/answer`, { decision: 'approved' })).status).toBe(200)
  })
})
