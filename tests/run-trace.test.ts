/** The trace and the box detail of real runs, through the services and the routes. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { exit, type Span } from '@ap/core'
import { createApp, type Platform } from '@ap/control-api'
import { defineComponent, library } from '@ap/components'
import type { RunStep, RunTrace, SpanPage } from '@ap/services'
import { basicLib, deploy, miniPlatform, T } from './helpers.ts'

const order = defineComponent({
  kind: 'trigger', name: 'triggers/order', config: z.object({}),
  input: z.object({ email: z.string(), items: z.array(z.number()) }), output: z.object({ email: z.string(), items: z.array(z.number()) }),
  async run({ input }) { return input },
})
/** Fails its first try for item 2, always for item 3. */
const look = defineComponent({
  kind: 'code', name: 'code/look', config: z.object({ tries: z.number().default(2) }), input: z.object({ n: z.number() }), output: z.object({ n: z.number() }),
  async run({ input, ctx }) {
    if (input.n === 3 || (input.n === 2 && ctx.attempt === 1)) throw new Error(`line ${input.n} is not there`)
    return { n: input.n }
  },
})
const write = defineComponent({
  kind: 'agent', name: 'agents/write', config: z.object({ model: z.string().default('fake-x'), prompt: z.string().default('greet') }), input: z.object({ email: z.string() }), output: z.object({ text: z.string() }),
  async run({ input, config, ctx }) {
    const p = await ctx.prompt(config.prompt, { who: input.email })
    return { text: (await ctx.model.generate({ model: config.model, prompt: p.text })).text }
  },
})
const ask = defineComponent({
  kind: 'review', name: 'reviews/ask', config: z.object({}), ports: ['approved', 'rejected'], input: z.object({ text: z.string() }), output: z.object({ text: z.string() }),
  async run({ input, ctx }) {
    const a = await ctx.askHuman({ question: 'Send this?', data: input, options: ['approved', 'rejected'] })
    return exit(a.decision, input)
  },
})
const WF = `workflow: orders
version: 1
nodes:
  start: { use: triggers/order }
  lines: { use: flow/for-each, over: $.trigger.items }
  look: { use: code/look, in: { n: $.item }, config: { on_fail: skip } }
  write: { use: agents/write, in: { email: $.trigger.email } }
  check: { use: reviews/ask, in: { text: $.nodes.write.text } }
  end: { use: code/double, in: { n: $.nodes.lines.count } }
edges:
  - start -> lines
  - lines -> look
  - lines.done -> write
  - write -> check
  - check.approved -> end
`

let p: Platform
let app: ReturnType<typeof createApp>
let runId = ''
let layer = ''
const as = (tenant = T, role = 'agency-owner') => ({ headers: { authorization: 'Bearer k-test', 'x-tenant-id': tenant, 'x-role': role } })
const get = async <R,>(path: string, o = as()): Promise<{ status: number; body: R; text: string }> => {
  const r = await app.request(path, o)
  const text = await r.text()
  return { status: r.status, body: JSON.parse(text), text }
}
const all = (s: Span): Span[] => [s, ...s.children.flatMap(all)]

beforeAll(async () => {
  p = await miniPlatform([...basicLib, library.find((c) => c.name === 'flow/for-each')!, order, look, write, ask], { fakeModel: () => 'Dear customer' })
  app = createApp(p, { apiKey: 'k-test' })
  await p.services.admin.ensureTenant('t2')
  await p.services.prompts.addVersion(T, 'greet', 'Write to {{who}}', { by: 'a' })
  layer = await p.services.prompts.setLayer(T, 'greet', 'acme', 'Always be formal.')
  await p.services.memory.approve(T, await p.services.memory.propose(T, { scope: 'global', text: 'Never say sorry.' }), 'owner')
  await deploy(p, WF)
  runId = ((await p.services.ingress.api(T, 'orders', { email: 'ana@shop.example', items: [1, 2, 3] }, { customer: 'acme' })) as { runId: string }).runId
  await p.worker.drain()
})
afterAll(() => p.close())

describe('GET /v1/runs/:id/trace', () => {
  it('while the run waits: the for-each is one row with its items, the wait is open', async () => {
    const { status, body } = await get<RunTrace>(`/v1/runs/${runId}/trace`)
    expect(status).toBe(200)
    expect(body.status).toBe('waiting')
    expect(body.root.state).toBe('waiting')
    expect(body.root.children.filter((c) => c.kind !== 'queue').map((c) => [c.kind, c.name, c.state])).toEqual([['box', 'start', 'ok'], ['loop', 'lines', 'ok'], ['box', 'write', 'ok'], ['box', 'check', 'waiting']])
    const loop = body.root.children.find((c) => c.kind === 'loop')!
    expect(loop.count).toBe(3)
    expect(loop.children.map((i) => [i.item, i.state, i.children.map((b) => b.id)])).toEqual([[0, 'ok', ['box:look:1']], [1, 'ok', ['box:look:2']], [2, 'failed', ['box:look:3']]])
    expect(loop.children[1]!.children[0]!.children.map((x) => [x.kind, x.attempt, x.state])).toEqual([['try', 1, 'failed'], ['try', 2, 'ok']])
    expect(all(body.root).find((s) => s.kind === 'model')).toMatchObject({ node: 'write', tokensIn: expect.any(Number), state: 'ok', visit: 1 })
    expect(all(body.root).find((s) => s.kind === 'person')).toMatchObject({ node: 'check', end: null, state: 'waiting' })
    expect(body.totals).toMatchObject({ failed: 1, retries: 2, modelCalls: 1 })
    expect(body.root.children.find((c) => c.name === 'write')!.notes).toMatchObject([{ type: 'memory.used', text: '1' }])
  })

  it('carries no prompt, input, output or hidden value', async () => {
    const { text } = await get(`/v1/runs/${runId}/trace`)
    for (const secret of ['ana@shop', 'Always be formal', 'Dear customer', 'Never say sorry', 'private', 'REDACTED']) expect(text).not.toContain(secret)
  })

  it('a page of the items, and a clear 404 for a span or run that is not there', async () => {
    const page = (await get<SpanPage>(`/v1/runs/${runId}/trace?span=loop:lines:1&offset=1&limit=1`)).body
    expect([page.total, page.children.map((c) => c.item)]).toEqual([3, [1]])
    expect(await get(`/v1/runs/${runId}/trace?span=nope`)).toMatchObject({ status: 404, body: { error: 'this run has no such span' } })
    expect(await get('/v1/runs/run_none/trace')).toMatchObject({ status: 404, body: { error: 'run not found' } })
    expect((await get(`/v1/runs/${runId}/trace?limit=0`)).status).toBe(400)
    const small = (await get<RunTrace>(`/v1/runs/${runId}/trace?limit=5`)).body
    expect(small.shown).toBeLessThanOrEqual(5)
    expect(small.totals.spans).toBeGreaterThan(5)
  })

  it('is not there for another workspace, and closed to the client and to nobody', async () => {
    for (const path of [`/v1/runs/${runId}/trace`, `/v1/runs/${runId}/trace?span=loop:lines:1`, `/v1/runs/${runId}/steps/write`]) {
      expect((await get(path, as('t2'))).status).toBe(404)
      expect((await get(path, as(T, 'client-admin'))).status).toBe(403)
      expect((await app.request(path)).status).toBe(401)
    }
  })
})

describe('GET /v1/runs/:id/steps/:node', () => {
  it('gives one visit with its data, its calls in full and the texts its prompt was made of', async () => {
    const { body } = await get<RunStep>(`/v1/runs/${runId}/steps/write`)
    expect(body.box).toMatchObject({ nodeId: 'write', visit: 1, status: 'ok', output: { text: 'Dear customer' } })
    expect(body.events.find((e) => e.type === 'call.model')!.data.input.prompt).toContain('Always be formal.')
    expect(body.prompts).toMatchObject([{ key: 'greet', version: 1, text: 'Write to {{who}}' }])
    expect(body.customerTexts).toEqual([{ id: layer, key: 'greet', customer: 'acme', customerName: null, version: 1, mode: 'add', text: 'Always be formal.' }])
    expect(body.memories).toMatchObject([{ text: 'Never say sorry.' }])
  })

  it('hidden values stay markers', async () => {
    const { text, body } = await get<RunStep>(`/v1/runs/${runId}/steps/write`)
    expect(body.box.input).toEqual({ email: '[REDACTED_EMAIL]' })
    expect(text).not.toContain('ana@shop')
    expect(text).not.toMatch(/private_|sealed1:/)
  })

  it('the second visit has its own tries, not those of the others', async () => {
    const { body } = await get<RunStep>(`/v1/runs/${runId}/steps/look?visit=2`)
    expect(body.box).toMatchObject({ visit: 2, attempt: 2, status: 'ok' })
    expect(body.events.map((e) => e.type)).toEqual(['node.started', 'node.retried', 'node.finished'])
    expect((await get(`/v1/runs/${runId}/steps/look?visit=9`)).status).toBe(404)
    expect((await get(`/v1/runs/${runId}/steps/look?visit=x`)).status).toBe(400)
  })

  it('an early box of a long run still shows its calls, a page at a time', async () => {
    await p.root.query(`insert into events (tenant_id, run_id, seq, type, node_id, ts, data) select $2, $1, g, 'call.tool', 'write', now(), jsonb_build_object('visit', 1, 'name', 'shop', 'output', repeat('x', 200)) from generate_series(1001, 3500) g`, [runId, T])
    const first = (await get<RunStep>(`/v1/runs/${runId}/steps/write`)).body
    expect(first.events).toHaveLength(100)
    expect(first.events.some((e) => e.type === 'call.model')).toBe(true)
    expect(first.eventsTotal).toBeGreaterThan(2500)
    const next = (await get<RunStep>(`/v1/runs/${runId}/steps/write?after=${first.events.at(-1)!.seq}`)).body
    expect(next.events[0]!.seq).toBeGreaterThan(first.events.at(-1)!.seq)
    const trace = await get<RunTrace>(`/v1/runs/${runId}/trace`)
    expect(trace.body.totals.calls).toBeGreaterThan(2500)
    expect(trace.body.shown).toBeLessThanOrEqual(1500)
    expect(trace.text.length).toBeLessThan(800_000)
    await p.root.query('delete from events where run_id = $1 and seq > 1000', [runId])
  })
})

describe('GET /v1/runs/:id/document', () => {
  const ref = `${T}/mail/m1/order.pdf`
  const page = `${T}/mail/m1/note.html`
  const other = `${T}/mail/m2/secret.txt`
  const url = (r: string) => `/v1/runs/${runId}/document?ref=${encodeURIComponent(r)}`
  beforeAll(async () => {
    const keep = async (key: string, filename: string, type: string, run: string | null) => {
      await p.documents.put(key, `body of ${filename}`, { contentType: type })
      await p.root.query('insert into documents (tenant_id, key, filename, content_type, run_id) values ($1,$2,$3,$4,$5)', [T, key, filename, type, run])
    }
    await keep(ref, 'Order "7".pdf', 'application/pdf', runId)
    await keep(page, 'note.html', 'text/html', runId)
    await keep(other, 'secret.txt', 'text/plain', 'run_other')
  })

  it('opens a document of this run, and says so in the audit log', async () => {
    const r = await app.request(url(ref), as())
    expect(r.status).toBe(200)
    expect(await r.text()).toBe('body of Order "7".pdf')
    expect(r.headers.get('content-type')).toBe('application/pdf')
    expect(r.headers.get('content-disposition')).toMatch(/^inline; filename="Order__7_.pdf"/)
    expect(r.headers.get('cache-control')).toBe('no-store')
    expect((await p.services.admin.audit(T))[0]).toMatchObject({ action: 'document.opened', target: runId, detail: { ref } })
  })

  it('a page with script in it is only ever a download', async () => {
    const r = await app.request(url(page), as())
    expect(r.headers.get('content-type')).toBe('application/octet-stream')
    expect(r.headers.get('content-disposition')).toMatch(/^attachment/)
    expect(r.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('refuses the document of another run, a made-up one, another workspace and the client', async () => {
    expect((await get(url(other))).status).toBe(404)
    expect((await get(url('../../etc/passwd'))).status).toBe(404)
    expect((await get(url(ref), as('t2'))).status).toBe(404)
    expect((await get(url(ref), as(T, 'client-admin'))).status).toBe(403)
    expect((await app.request(url(ref))).status).toBe(401)
    expect((await get(`/v1/runs/${runId}/document`)).status).toBe(400)
  })
})

describe('GET /v1/runs/:id', () => {
  it('names the customer text a run used, and an old one stays readable after a new one', async () => {
    await p.services.prompts.setLayer(T, 'greet', 'acme', 'Be short.')
    const { body } = await get<any>(`/v1/runs/${runId}`)
    expect(body.customerTexts).toEqual([{ id: layer, key: 'greet', customer: 'acme', customerName: null, version: 1, mode: 'add', text: 'Always be formal.' }])
    expect(body.memories).toHaveLength(1)
  })

  it('view=summary has the run and its reviews without the boxes and events', async () => {
    const { body } = await get<any>(`/v1/runs/${runId}?view=summary`)
    expect(body).toMatchObject({ run: { id: runId, status: 'waiting', purged: false }, nodes: [], events: [], prompts: [] })
    expect(body.reviews).toHaveLength(1)
    expect(body.eventsTotal).toBeGreaterThan(5)
  })
})

describe('after the answer', () => {
  it('the wait has an end and the name of who answered; a replay waited for nobody', async () => {
    const [open] = await p.services.runs.openReviews(T)
    await p.services.runs.answerReview(T, open!.id, { decision: 'approved', by: 'bob' })
    await p.worker.drain()
    const done = (await get<RunTrace>(`/v1/runs/${runId}/trace`)).body
    expect(done.status).toBe('finished')
    expect(all(done.root).every((s) => s.end !== null)).toBe(true)
    expect(all(done.root).find((s) => s.kind === 'person')).toMatchObject({ by: 'bob', decision: 'approved', state: 'ok' })

    const again = await p.engine.replay({ tenantId: T, sourceRunId: runId })
    const replay = (await get<RunTrace>(`/v1/runs/${again.runId}/trace`)).body
    expect(replay.status).toBe('finished')
    expect(all(replay.root).find((s) => s.kind === 'model')).toMatchObject({ replayed: true, ms: 0 })
    expect(all(replay.root).find((s) => s.kind === 'person')).toMatchObject({ replayed: true, ms: 0 })
    expect(replay.root.children.find((c) => c.kind === 'loop')!.children).toHaveLength(3)
  })

  it('a run whose data was deleted keeps its boxes and times', async () => {
    const id = runId
    await p.root.query(`update events set data = '{"purged": true}' where run_id = $1 and (type like 'call.%' or type like 'node.%' or type like 'review.%')`, [id])
    await p.root.query(`update runs set meta = meta || '{"purged": true}' where id = $1`, [id])
    const { status, body } = await get<RunTrace>(`/v1/runs/${id}/trace`)
    expect(status).toBe(200)
    expect(body.purged).toBe(true)
    expect(all(body.root).filter((s) => s.kind === 'box').map((s) => s.name).sort()).toEqual(['check', 'end', 'look', 'look', 'look', 'start', 'write'])
  })
})
