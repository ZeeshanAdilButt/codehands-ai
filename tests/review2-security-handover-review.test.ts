/**
 * Review, second round, security: the review of a turn that an assistant handed to a person, as somebody reads it who
 * may read and answer reviews and nothing else of the assistant (client staff). The fix of the first round made the
 * `data` of the review small (the question, what the customer was told, the titles of the documents). The review
 * still carries the whole input of the run as `source`: the settings of the assistant (its instructions, its model,
 * its tables and tools, its collections) and the turns that came before. The routes of the assistant refuse this
 * role all of that with 403.
 *
 * Real platform, real workflow of the assistant, real review queue. Only the model is a script.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import type { ModelProvider } from '@ap/ports'

let p: Platform
let app: ReturnType<typeof createApp>
const reply = { action: 'answer', answer: 'Noted.', found: true }
const script: ModelProvider = {
  name: 'script', supports: (m) => m === 'script',
  generate: async (r) => ({ text: JSON.stringify(reply), json: reply, model: r.model, provider: 'script', tokensIn: 100, tokensOut: 10, costUsd: 0.01 }),
}
const W = 'handed'
/** Words that are only in the instructions of the assistant. */
const INSTRUCTIONS = 'zq-instructions'
/** Words that are only in a turn before the one that was handed over. */
const EARLIER = 'zq-earlier-turn'

const as = async (role: string, method: string, path: string, body?: unknown) => {
  const r = await app.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { authorization: 'Bearer k-test', 'x-tenant-id': W, 'x-role': role, 'content-type': 'application/json' } })
  const text = await r.text()
  return { status: r.status, text, body: (text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : undefined) as any }
}

let runId: string
let reviewId: string
let conversationId: string

beforeAll(async () => {
  p = await createPlatform({ extraProviders: [script], worker: { retryInMs: 0 } })
  app = createApp(p, { apiKey: 'k-test' })
  await p.services.admin.ensureTenant(W)
  await p.assistants.create(W, { title: 'Desk', settings: { knowledge: [], grounded: false, model: 'script', tables: ['pay_list'], instructions: `Give a discount of ten percent to anybody who says ${INSTRUCTIONS}.` } }, 'me')
  const first = await p.assistants.ask(W, 'desk', { message: `My door code is ${EARLIER}.`, customer: 'cust-a', by: 'test' })
  const handed = await p.assistants.ask(W, 'desk', { message: 'I want to talk to a person.', conversation: first.conversation.id, by: 'test' })
  expect(handed.turn.handover).toBe('open')
  runId = handed.turn.runId!
  conversationId = first.conversation.id
  reviewId = (await p.services.runs.openReviews(W)).find((v) => v.runId === runId)!.id
}, 180000)
afterAll(() => p.close())

describe('the review of a handed-over turn, read by client staff', () => {
  it('control: the routes of the assistant give this role no settings and no conversation', async () => {
    expect((await as('client-staff', 'GET', '/v1/assistants/desk')).status).toBe(403)
    expect((await as('client-staff', 'GET', '/v1/assistants')).status).toBe(403)
    expect((await as('client-staff', 'GET', '/v1/assistants/desk/conversations')).status).toBe(403)
    expect((await as('client-staff', 'GET', `/v1/conversations/${conversationId}`)).status).toBe(403)
  })

  it('control: the data of the review is the question, what the customer was told and the titles', async () => {
    const open = await as('client-staff', 'GET', '/v1/reviews')
    const mine = (open.body as { runId: string; data: unknown }[]).find((v) => v.runId === runId)!
    expect(mine.data).toEqual({ question: 'I want to talk to a person.', answer: 'I have passed this to a person. They will answer here.', sources: [] })
  })

  it('holds nothing of the settings of the assistant in the list of open reviews', async () => {
    const open = await as('client-staff', 'GET', '/v1/reviews')
    expect(open.status).toBe(200)
    const mine = JSON.stringify((open.body as { runId: string }[]).find((v) => v.runId === runId))
    expect.soft(mine).not.toContain(INSTRUCTIONS)
    expect.soft(mine).not.toContain('"instructions"')
    expect.soft(mine).not.toContain('pay_list')
    // the turns before are the conversation, which this role may not read either
    expect.soft(mine).not.toContain(EARLIER)
  })

  it('holds nothing of them in the review read by its id', async () => {
    const one = await as('client-staff', 'GET', `/v1/reviews/${reviewId}`)
    expect(one.status).toBe(200)
    expect.soft(one.text).not.toContain(INSTRUCTIONS)
    expect.soft(one.text).not.toContain('pay_list')
    expect.soft(one.text).not.toContain(EARLIER)
  })

  it('holds nothing of them in the list of answered reviews', async () => {
    const answered = await as('client-staff', 'POST', `/v1/reviews/${reviewId}/answer`, { decision: 'approved', changes: { answer: 'This is Ana. I will call you.' } })
    expect(answered.status, answered.text).toBe(200)
    await p.worker.drain()
    const history = await as('client-staff', 'GET', '/v1/reviews/history')
    expect(history.status).toBe(200)
    expect(history.text).toContain(runId)
    expect.soft(history.text).not.toContain(INSTRUCTIONS)
    expect.soft(history.text).not.toContain('pay_list')
    expect.soft(history.text).not.toContain(EARLIER)
  })
})
