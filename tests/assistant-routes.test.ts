/** The routes of assistants and conversations, through the app with its permissions. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createPlatform, ROUTES, type Platform } from '@ap/control-api'
import type { ModelProvider } from '@ap/ports'
import { AssistantService } from '@ap/services'
import { T } from './helpers.ts'

let p: Platform
let app: ReturnType<typeof createApp>
let reply: unknown = {}
const script: ModelProvider = {
  name: 'script', supports: (m) => m === 'script',
  generate: async (r) => ({ text: JSON.stringify(reply), json: reply, model: r.model, provider: 'script', tokensIn: 300, tokensOut: 30, costUsd: 0.02 }),
}
const call = async (method: string, path: string, body?: unknown, o: { role?: string; tenant?: string } = {}) => {
  const r = await app.request(path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { authorization: 'Bearer k-test', 'content-type': 'application/json', 'x-tenant-id': o.tenant ?? T, 'x-role': o.role ?? 'agency-owner' },
  })
  const text = await r.text()
  return { status: r.status, body: (text ? JSON.parse(text) : undefined) as any }
}
const CUSTOMER_KEYS = ['at', 'handedOver', 'id', 'n', 'role', 'sources', 'status', 'text']

beforeAll(async () => {
  p = await createPlatform({ extraProviders: [script], worker: { retryInMs: 0 } })
  app = createApp(p, { apiKey: 'k-test' })
  await p.services.admin.ensureTenant(T)
  await p.services.admin.ensureTenant('t2')
  await p.knowledge.create(T, { title: 'Help' }, 'me')
  await p.knowledge.add(T, 'help', { id: 'zq-doc-card', title: 'Card', data: 'The refund of a card fee takes 5 days.' }, 'me')
}, 120000)
afterAll(() => p.close())

describe('the routes of assistants', () => {
  it('each have a rule for who may call them', () => {
    const mine = app.routes.filter((r) => r.method !== 'ALL' && /^\/v1\/(assistants|conversations)/.test(r.path)).map((r) => `${r.method} ${r.path}`).sort()
    expect(mine).toEqual([
      'DELETE /v1/assistants/:name', 'GET /v1/assistants', 'GET /v1/assistants/:name', 'GET /v1/assistants/:name/conversations', 'GET /v1/assistants/tools', 'GET /v1/conversations/:id',
      'PATCH /v1/assistants/:name', 'POST /v1/assistants', 'POST /v1/assistants/:name/ask',
    ])
    for (const r of mine) expect(ROUTES[r], r).toEqual({ perm: r.startsWith('GET') ? 'platform.read' : 'build.write' })
  })

  it('list the tool names an assistant may be given, with what each says of itself', async () => {
    await p.services.mcp.upsertSource(T, { name: 'crm', transportType: 'http', url: 'https://crm.example.test/mcp', allowTools: ['find_customer'] })
    await p.services.mcp.upsertSource(T, { name: 'open', transportType: 'http', url: 'https://open.example.test/mcp' })
    const r = await call('GET', '/v1/assistants/tools')
    expect(r.status).toBe(200)
    const names = r.body.tools.map((t: { name: string }) => t.name) as string[]
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)))
    expect(names).toEqual(expect.arrayContaining(['search-memory', 'table-update', 'mcp.crm.find_customer']))
    // what an assistant gets by its own settings is not offered by name
    for (const own of ['search-knowledge', 'list-knowledge', 'table-find']) expect(names).not.toContain(own)
    expect(r.body.tools.every((t: { reads: boolean }) => typeof t.reads === 'boolean')).toBe(true)
    expect(r.body.tools.find((t: { name: string }) => t.name === 'table-update').reads).toBe(false)
    expect(r.body.unlisted).toEqual(['open'])
    // another workspace has its own connections
    const other = (await call('GET', '/v1/assistants/tools', undefined, { tenant: 't2' })).body
    expect(other.unlisted).toEqual([])
    expect(other.tools.map((t: { name: string }) => t.name)).not.toContain('mcp.crm.find_customer')
    expect(await call('POST', '/v1/assistants', { title: 'Tools' })).toMatchObject({ status: 400, body: { error: 'An assistant cannot be called "tools". Choose another name.' } })
    await p.services.mcp.removeSource(T, 'crm')
    await p.services.mcp.removeSource(T, 'open')
  })

  it('make, list, read and change an assistant', async () => {
    expect((await call('GET', '/v1/assistants')).body).toEqual({ assistants: [] })
    const made = await call('POST', '/v1/assistants', { title: 'Help', settings: { knowledge: ['help'], model: 'script' } })
    expect(made).toMatchObject({ status: 201, body: { name: 'help', title: 'Help', workflow: 'assistant-help', revision: 1, settings: { knowledge: ['help'], grounded: true, show: { customer: 'titles', admin: 'full' } } } })
    expect((await call('GET', '/v1/assistants')).body.assistants.map((a: { name: string }) => a.name)).toEqual(['help'])
    expect((await call('GET', '/v1/assistants/help')).body).toMatchObject({ name: 'help', settings: { model: 'script' } })
    const changed = await call('PATCH', '/v1/assistants/help', { title: 'Help desk', settings: { show: { customer: 'quotes' } } })
    expect(changed).toMatchObject({ status: 200, body: { title: 'Help desk', revision: 2, settings: { knowledge: ['help'], model: 'script', show: { customer: 'quotes', admin: 'full' } } } })
  })

  it('answer plainly when something is wrong', async () => {
    expect(await call('POST', '/v1/assistants', { title: 'Help' })).toMatchObject({ status: 409, body: { error: 'there is already an assistant "help"' } })
    expect((await call('POST', '/v1/assistants', { name: 'Not A Name', title: 'X' })).status).toBe(400)
    expect((await call('POST', '/v1/assistants', { settings: {} })).status).toBe(400)
    expect(await call('POST', '/v1/assistants', { title: 'Odd', settings: { followUps: 'sometimes' } })).toMatchObject({ status: 400, body: { error: 'bad request' } })
    expect((await call('POST', '/v1/assistants', { title: 'Desk', workflow: 'no-such-workflow' })).body.error).toBe('the workflow "no-such-workflow" is not live')
    expect((await call('PATCH', '/v1/assistants/help', { settings: { maxSteps: 0 } })).status).toBe(400)
    expect((await call('GET', '/v1/assistants/nobody')).status).toBe(404)
    expect((await call('PATCH', '/v1/assistants/nobody', { title: 'X' })).status).toBe(404)
    expect((await call('POST', '/v1/assistants/nobody/ask', { message: 'Hello' })).status).toBe(404)
    expect((await call('POST', '/v1/assistants/help/ask', {})).status).toBe(400)
    expect((await call('POST', '/v1/assistants/help/ask', { message: 'Hello', conversation: 'conv_none' })).status).toBe(404)
    expect((await call('GET', '/v1/conversations/conv_none')).status).toBe(404)
    expect((await call('GET', '/v1/assistants/nobody/conversations')).status).toBe(404)
  })

  it('are closed to another workspace and to a role that may not build', async () => {
    expect((await call('GET', '/v1/assistants', undefined, { tenant: 't2' })).body).toEqual({ assistants: [] })
    expect((await call('GET', '/v1/assistants/help', undefined, { tenant: 't2' })).status).toBe(404)
    expect((await call('POST', '/v1/assistants/help/ask', { message: 'Hello' }, { tenant: 't2' })).status).toBe(404)
    for (const role of ['client-admin', 'client-staff']) {
      expect((await call('GET', '/v1/assistants', undefined, { role })).status, role).toBe(403)
      expect((await call('POST', '/v1/assistants/help/ask', { message: 'Hello' }, { role })).status, role).toBe(403)
    }
  })
})

describe('asking through the routes', () => {
  let conversation = ''
  let runId = ''

  it('answers with the conversation and both views of the turn, side by side', async () => {
    reply = { action: 'answer', answer: 'A card fee is refunded in 5 days [1].', cites: [1], found: true }
    const r = await call('POST', '/v1/assistants/help/ask', { message: 'How long does the refund of a card fee take?', customer: 'walk-in-9' })
    expect(r.status).toBe(200)
    conversation = r.body.conversation.id
    runId = r.body.admin.runId
    expect(r.body.conversation).toMatchObject({ assistant: 'help', status: 'open', turns: 2, customer: 'walk-in-9', startedBy: expect.any(String) })
    expect(r.body.admin).toMatchObject({
      n: 2, role: 'assistant', status: 'done', text: 'A card fee is refunded in 5 days [1].', handedOver: false, found: true, cites: [1], handover: null,
      question: 'How long does the refund of a card fee take?', cost: { usd: 0.02, tokensIn: 300, tokensOut: 30 }, runId: expect.stringMatching(/^run_/),
    })
    expect(r.body.admin.sources[0]).toMatchObject({ n: 1, base: 'help', document: 'zq-doc-card', match: expect.any(Number), by: expect.any(Array) })
    expect(r.body.admin.steps.map((s: { kind: string }) => s.kind)).toEqual(['search', 'model'])
    // the customer's side of the same turn: the words, and the passage the answer rests on, because the setting is `quotes`
    expect(r.body.customer).toEqual({
      id: r.body.admin.id, n: 2, role: 'assistant', text: 'A card fee is refunded in 5 days [1].', at: r.body.admin.at, status: 'done', handedOver: false,
      sources: [{ n: 1, title: 'Card', page: 1, quote: 'The refund of a card fee takes 5 days.' }],
    })
    // the run itself stays behind the permissions of runs
    expect((await call('GET', `/v1/runs/${runId}`)).body.run).toMatchObject({ workflow: 'assistant-help', trigger: 'chat', customer: 'walk-in-9' })
  })

  it('lists the conversations of an assistant, and reads one for either audience', async () => {
    const list = await call('GET', '/v1/assistants/help/conversations')
    expect(list.body.conversations).toMatchObject([{ id: conversation, assistant: 'help', status: 'open', turns: 2, customer: 'walk-in-9' }])
    expect((await call('GET', '/v1/assistants/help/conversations?customer=somebody-else')).body.conversations).toEqual([])
    expect((await call('GET', '/v1/assistants/help/conversations?limit=0')).status).toBe(400)
    const admin = await call('GET', `/v1/conversations/${conversation}`)
    expect(admin.body.turns.map((t: { role: string }) => t.role)).toEqual(['customer', 'assistant'])
    expect(admin.body.turns[1]).toMatchObject({ runId, found: true, steps: expect.any(Array), sources: expect.any(Array), cost: { usd: 0.02 } })
    expect(admin.body.turns[0]).toMatchObject({ role: 'customer', text: 'How long does the refund of a card fee take?', by: expect.any(String) })
    const customer = await call('GET', `/v1/conversations/${conversation}?as=customer`)
    expect(customer.body.conversation).toEqual({ id: conversation, assistant: 'help', status: 'open', turns: 2, updatedAt: expect.any(String) })
    for (const t of customer.body.turns) expect(Object.keys(t).filter((key) => !CUSTOMER_KEYS.includes(key))).toEqual([])
    expect(customer.body.turns[1].sources).toEqual([{ n: 1, title: 'Card', page: 1, quote: 'The refund of a card fee takes 5 days.' }])
    const text = JSON.stringify(customer.body)
    for (const hidden of [runId, 'zq-doc-card', 'walk-in-9', '"match"', '"steps"', '"cost"', '"question"', '"by"', 'keyword']) expect(text, hidden).not.toContain(hidden)
    expect((await call('GET', `/v1/conversations/${conversation}`, undefined, { tenant: 't2' })).status).toBe(404)
  })

  it('shows what the settings of now allow, also of a turn that was answered before they changed', async () => {
    await call('PATCH', '/v1/assistants/help', { settings: { show: { customer: 'none', admin: 'none' } } })
    const customer = (await call('GET', `/v1/conversations/${conversation}?as=customer`)).body.turns[1]
    expect(customer).toEqual({ id: customer.id, n: 2, role: 'assistant', text: 'A card fee is refunded in 5 days.', at: customer.at, status: 'done', handedOver: false })
    const admin = (await call('GET', `/v1/conversations/${conversation}`)).body.turns[1]
    expect(admin).not.toHaveProperty('sources')
    expect(admin.steps).toEqual([{ kind: 'search', name: 'help', found: 1 }, { kind: 'model', name: 'answer' }])
    expect(admin).toMatchObject({ runId, question: 'How long does the refund of a card fee take?', cites: [1] })
    await call('PATCH', '/v1/assistants/help', { settings: { show: { customer: 'titles', admin: 'full' } } })
  })

  it('answers 202 with the pending turn when the run takes longer than a call waits, and 409 for the next message', async () => {
    // as in a process with no worker of its own and no patience
    const quick = new AssistantService({ ...p.assistants.deps, kick: undefined, waitMs: 0 })
    const slow = createApp({ ...p, assistants: quick }, { apiKey: 'k-test' })
    const post = (body: unknown) => slow.request('/v1/assistants/help/ask', { method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer k-test', 'content-type': 'application/json', 'x-tenant-id': T, 'x-role': 'agency-owner' } })
    const r = await post({ message: 'And how long for a card fee again?', conversation })
    expect(r.status).toBe(202)
    const body = (await r.json()) as any
    expect(body.admin).toMatchObject({ n: 4, status: 'pending', text: '', runId: expect.stringMatching(/^run_/) })
    expect(body.customer).toEqual({ id: body.admin.id, n: 4, role: 'assistant', text: '', at: body.admin.at, status: 'pending', handedOver: false })
    const again = await post({ message: 'Hello?', conversation })
    expect(again.status).toBe(409)
    expect(((await again.json()) as any).error).toMatch(/still answering the last message/)
    await p.worker.drain()
    const done = (await call('GET', `/v1/conversations/${conversation}?as=customer`)).body
    expect(done.turns.map((t: { status: string }) => t.status)).toEqual(['done', 'done', 'done', 'done'])
    expect(done.turns[3]).toMatchObject({ text: 'A card fee is refunded in 5 days [1].', sources: [{ n: 1, title: 'Card' }] })
  })

  it('tells both sides that a person was asked, and only the client\'s own people why', async () => {
    reply = { action: 'answer', answer: 'It takes 5 days [1].', found: true }
    const r = await call('POST', '/v1/assistants/help/ask', { message: 'Can I talk to a person about my card fee?', conversation })
    expect(r.status).toBe(200)
    expect(r.body.conversation.status).toBe('waiting-person')
    expect(r.body.customer).toMatchObject({ handedOver: true, text: 'I have passed this to a person. They will answer here.', sources: [] })
    expect(r.body.admin).toMatchObject({ handedOver: true, handoverState: 'open', handover: { rule: 'asked', reason: 'the customer asked for a person' } })
    expect(JSON.stringify(r.body.customer)).not.toContain('asked for a person')
    const review = (await call('GET', '/v1/reviews')).body.find((v: { runId: string }) => v.runId === r.body.admin.runId)
    expect((await call('POST', `/v1/reviews/${review.id}/answer`, { decision: 'approved', comment: 'This is Ana. I will call you today.' })).status).toBeLessThan(300)
    await p.worker.drain()
    const c = (await call('GET', `/v1/conversations/${conversation}?as=customer`)).body
    expect(c.conversation.status).toBe('open')
    expect(c.turns.at(-1)).toEqual({ id: expect.any(String), n: 7, role: 'person', text: 'This is Ana. I will call you today.', at: expect.any(String), status: 'done', handedOver: false })
    expect((await call('GET', `/v1/conversations/${conversation}`)).body.turns.at(-1)).toMatchObject({ role: 'person', by: expect.any(String), runId: r.body.admin.runId })
  })

  it('removes an assistant with its conversations', async () => {
    expect(await call('DELETE', '/v1/assistants/help')).toMatchObject({ status: 200, body: { conversations: 1 } })
    expect((await call('GET', '/v1/assistants/help')).status).toBe(404)
    expect((await call('GET', `/v1/conversations/${conversation}`)).status).toBe(404)
    // the run of a turn is still in the run record
    expect((await call('GET', `/v1/runs/${runId}`)).status).toBe(200)
  })
})
