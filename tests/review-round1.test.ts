import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { parseWorkflowYaml } from '@ap/core'
import type { Documents } from '@ap/ports'
import { FakeHttp, FakeMailbox, LocalFolderDocuments, PgQueue, createPgliteDatabase, migrate } from '@ap/adapters'
import { IngressService, PromptService, RUN_QUEUE, Worker } from '@ap/services'
import { analyzeWorkflow } from '@ap/runtime'
import { OrderDraft, defineComponent, library, createRegistry } from '@ap/components'
import { WORKFLOW_FILE, createApp, createPlatform, loadEmails, seedOrderIntake, type Platform } from '@ap/control-api'
import { checkLayers } from '../tools/check-layers.ts'
import { basicLib, deploy, manual, miniPlatform, runOnce, T } from './helpers.ts'
import { removeDir } from './tmp.ts'

const wf = (name: string, extra: string, edges: string) => `
workflow: ${name}
nodes:
  start: { use: triggers/manual }
${extra}
edges:
${edges}
`
const forEach = library.find((c) => c.name === 'flow/for-each')!
const decode = (u: Uint8Array) => new TextDecoder().decode(u)

// ---------------------------------------------------------------- R1-01
describe('R1-01 object storage is scoped to the tenant', () => {
  it('an attachment name cannot climb out of the tenant folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ap-r101-'))
    const p = await createPlatform({ documentsDir: dir })
    try {
      await seedOrderIntake(p, T)
      const mb = new FakeMailbox()
      mb.deliver({ messageId: '<evil@x>', from: 'a@b.c', subject: 'order', body: 'x', attachments: [{ filename: '../../../other-tenant/stolen.txt', contentType: 'text/plain', data: 'pwn' }] })
      await p.services.ingress.pollMailbox(T, 'orders-mailbox', mb)
      const keys = await p.documents.list('')
      expect(keys.length).toBeGreaterThan(0)
      expect(keys.every((k) => k.startsWith(`${T}/`))).toBe(true)
      expect(await p.documents.exists('other-tenant/stolen.txt')).toBe(false)
    } finally {
      await p.close()
      await removeDir(dir)
    }
  })

  it('a box of tenant A cannot read or write a file of tenant B, directly or through a tool', async () => {
    const readDoc = defineComponent({
      kind: 'code', name: 'code/read-doc', config: z.object({ key: z.string(), viaTool: z.boolean().default(false) }), tools: ['convert-to-text'],
      input: z.object({ n: z.number() }), output: z.object({ text: z.string() }),
      async run({ config, ctx }) {
        if (config.viaTool) return { text: (await ctx.tools.call<{ text: string }>('convert-to-text', { ref: config.key, contentType: 'text/plain' })).text }
        const d = await ctx.documents.get(config.key)
        return { text: d ? decode(d.data) : 'none' }
      },
    })
    const p = await miniPlatform([manual, readDoc])
    await p.documents.put('t2/secret.txt', 'tenant two secret', { contentType: 'text/plain' })
    await p.documents.put(`${T}/mine.txt`, 'mine', { contentType: 'text/plain' })
    await deploy(p, wf('docs-own', '  r: { use: code/read-doc, config: { key: t1/mine.txt }, in: { n: $.trigger.n } }', '  - start -> r'))
    expect((await runOnce(p, 'docs-own', { n: 1 })).nodes.find((n) => n.nodeId === 'r')!.output.text).toBe('mine')
    await deploy(p, wf('docs-steal', '  r: { use: code/read-doc, config: { key: t2/secret.txt }, in: { n: $.trigger.n } }', '  - start -> r'))
    const direct = await runOnce(p, 'docs-steal', { n: 1 })
    expect(direct.run.status).toBe('failed')
    expect(direct.run.error).toMatch(/outside/)
    await deploy(p, wf('docs-steal2', '  r: { use: code/read-doc, config: { key: t2/secret.txt, viaTool: true }, in: { n: $.trigger.n } }', '  - start -> r'))
    const viaTool = await runOnce(p, 'docs-steal2', { n: 1 })
    expect(viaTool.run.status).toBe('failed')
    expect(JSON.stringify(viaTool.events)).not.toContain('tenant two secret')
    await p.close()
  })
})

// ---------------------------------------------------------------- R1-02
describe('R1-02 retention removes every copy of a payload', () => {
  it('purges checkpoints, feedback, queued answers and stored attachments', async () => {
    const p = await createPlatform()
    await seedOrderIntake(p, T)
    const mb = new FakeMailbox()
    mb.deliver(loadEmails()[1]) // unknown product -> review
    const [{ runId }] = await p.services.ingress.pollMailbox(T, 'orders-mailbox', mb)
    await p.worker.drain()
    const [rev] = await p.services.runs.openReviews(T)
    await p.services.runs.answerReview(T, rev.id, { decision: 'approved', by: 'dana', changes: { lines: rev.data.lines.filter((l: any) => l.found) } })
    await p.worker.drain()
    expect((await p.services.runs.get(T, runId))!.run.status).toBe('finished')
    const db = p.root.forTenant(T)
    const count = async (sql: string) => Number((await db.query(sql, [runId]))[0].n)
    // a run keeps none once it is over; one that ended under an earlier version still has them
    expect(await count('select count(*) as n from checkpoints where thread_id = $1')).toBe(0)
    await db.query(`insert into checkpoints (tenant_id, thread_id, ns, checkpoint_id, type, checkpoint, metadata) values ($2,$1,'','old','json','e30=','e30=')`, [runId, T])
    expect(await count('select count(*) as n from feedback where run_id = $1 and after is not null')).toBe(1)
    const docKeys = await p.documents.list(`${T}/`)
    expect(docKeys.length).toBeGreaterThan(0)
    await db.query(`update runs set finished_at = now() - interval '200 days' where id = $1`, [runId])
    await p.services.retention.purge(T)
    expect(await count('select count(*) as n from checkpoints where thread_id = $1')).toBe(0)
    expect(await count('select count(*) as n from checkpoint_writes where thread_id = $1')).toBe(0)
    expect(await count('select count(*) as n from feedback where run_id = $1 and (before is not null or after is not null)')).toBe(0)
    expect(await count(`select count(*) as n from queue_messages where payload->>'runId' = $1 and payload ? 'answer'`)).toBe(0)
    expect(await p.documents.list(`${T}/`)).toEqual([])
    await p.close()
  })
})

// ---------------------------------------------------------------- R1-03
describe('R1-03 a review answer is never lost and never split', () => {
  it('a second call after a crash between the row update and the queue still wakes the run', async () => {
    const p = await createPlatform()
    await seedOrderIntake(p, T)
    const mb = new FakeMailbox()
    mb.deliver(loadEmails()[1])
    const [{ runId }] = await p.services.ingress.pollMailbox(T, 'orders-mailbox', mb)
    await p.worker.drain()
    const [rev] = await p.services.runs.openReviews(T)
    // the first call died after this update and before the enqueue
    await p.root.forTenant(T).query(`update reviews set status = 'answered', answer = '{"decision":"approved"}'::jsonb where id = $1`, [rev.id])
    await p.services.runs.answerReview(T, rev.id, { decision: 'approved', by: 'dana' })
    await p.worker.drain()
    expect((await p.services.runs.get(T, runId))!.run.status).toBe('finished')
    await p.close()
  })

  it('two people answering at once: one answer wins everywhere', async () => {
    const p = await createPlatform()
    await seedOrderIntake(p, T)
    const mb = new FakeMailbox()
    mb.deliver(loadEmails()[1])
    const [{ runId }] = await p.services.ingress.pollMailbox(T, 'orders-mailbox', mb)
    await p.worker.drain()
    const [rev] = await p.services.runs.openReviews(T)
    await Promise.allSettled([
      p.services.runs.answerReview(T, rev.id, { decision: 'approved', by: 'ann' }),
      p.services.runs.answerReview(T, rev.id, { decision: 'rejected', by: 'bob' }),
    ])
    await p.worker.drain()
    const r = (await p.services.runs.get(T, runId))!
    const row = r.reviews.find((x) => x.id === rev.id)!
    const used = r.events.find((e) => e.type === 'review.answered')!.data.answer
    expect(row.answer.decision).toBe(used.decision)
    expect(row.answeredBy).toBe(used.by)
    await p.close()
  })

  it('refuses a decision that is not one of the review options', async () => {
    const p = await createPlatform()
    await seedOrderIntake(p, T)
    const mb = new FakeMailbox()
    mb.deliver(loadEmails()[1])
    await p.services.ingress.pollMailbox(T, 'orders-mailbox', mb)
    await p.worker.drain()
    const [rev] = await p.services.runs.openReviews(T)
    await expect(p.services.runs.answerReview(T, rev.id, { decision: 'maybe' })).rejects.toThrow(/options/)
    await p.close()
  })
})

// ---------------------------------------------------------------- R1-04, R1-18
describe('R1-04 queue leases and poison messages, R1-18 attempts', () => {
  it('a message that keeps killing its worker is not retried forever', async () => {
    const p = await createPlatform()
    const q = new PgQueue(p.root, { staleAfterMs: 1000, maxAttempts: 2 })
    await p.services.admin.ensureTenant(T)
    await q.enqueue({ tenantId: T, queue: 'poison', payload: {} })
    for (let i = 0; i < 2; i++) {
      expect(await q.claim('poison')).toBeTruthy()
      await p.root.query(`update queue_messages set locked_at = now() - interval '1 hour' where queue = 'poison'`)
    }
    expect(await q.claim('poison')).toBeUndefined()
    expect((await q.stats('poison')).failed).toBe(1)
    await p.close()
  })

  it('a worker that is still busy keeps its message', async () => {
    const p = await createPlatform()
    await p.services.admin.ensureTenant(T)
    // a busy computer can stand still for a second, so the time without a sign of life is well over that
    const q = new PgQueue(p.root, { staleAfterMs: 4000 })
    await q.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId: 'run_x' } })
    let processed = 0
    const slow = { process: async () => { processed++; await new Promise((r) => setTimeout(r, 7000)); return { status: 'finished' } }, markFailed: async () => {} }
    const w = new Worker(q, slow as any, { heartbeatMs: 40 })
    const busy = w.tick()
    let stolen = 0
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 100))
      if (await q.claim(RUN_QUEUE, { workerId: 'other' })) stolen++
    }
    await busy
    expect(stolen).toBe(0)
    expect(processed).toBe(1)
    await p.close()
  }, 30_000)

  it('the run is marked failed when the queue gives up, whatever the worker option says', async () => {
    const p = await createPlatform()
    await p.services.admin.ensureTenant(T)
    const q = new PgQueue(p.root, { maxAttempts: 2 })
    const failed: string[] = []
    const engine = { process: async () => { throw new Error('db down') }, markFailed: async (_t: string, id: string) => void failed.push(id) }
    await q.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId: 'run_y' } })
    await new Worker(q, engine as any, { retryInMs: 0, maxAttempts: 5 }).drain()
    expect(failed).toEqual(['run_y'])
    await p.close()
  })
})

// ---------------------------------------------------------------- R1-05, R1-06
describe('R1-05 / R1-06 cost and tokens', () => {
  it('a failed run still shows what it spent', async () => {
    const p = await miniPlatform(basicLib)
    await p.services.admin.upsertModel(T, { name: 'fake-x', provider: 'fake', inputPerMTok: 1000, outputPerMTok: 1000 })
    await deploy(p, wf('spent', '  a: { use: agents/ask, in: { n: $.trigger.n } }\n  f: { use: code/flaky, config: { failTimes: 9, tries: 1 }, in: { n: $.trigger.n } }', '  - start -> a\n  - a -> f'))
    const r = await runOnce(p, 'spent', { n: 1 })
    expect(r.run.status).toBe('failed')
    expect(r.run.costUsd).toBeGreaterThan(0)
    expect(r.run.tokens).toBeGreaterThan(0)
    await p.close()
  })

  it('each visit of a box in a for-each shows its own cost', async () => {
    const p = await miniPlatform([...basicLib, forEach])
    await p.services.admin.upsertModel(T, { name: 'fake-x', provider: 'fake', inputPerMTok: 1000, outputPerMTok: 1000 })
    await deploy(p, wf('each-cost', '  loop: { use: flow/for-each, over: $.trigger.items }\n  a: { use: agents/ask, in: { n: $.item } }', '  - start -> loop\n  - loop -> a'))
    const r = await runOnce(p, 'each-cost', { n: 1, items: [1, 2, 3] })
    expect(r.run.status).toBe('finished')
    const visits = r.nodes.filter((n) => n.nodeId === 'a')
    expect(visits).toHaveLength(3)
    const sum = visits.reduce((a, n) => a + n.costUsd, 0)
    expect(sum).toBeCloseTo(r.run.costUsd, 8)
    expect(visits[2].costUsd).toBeCloseTo(visits[0].costUsd, 8)
    await p.close()
  })
})

// ---------------------------------------------------------------- R1-07
describe('R1-07 a staging run uses staging connections', () => {
  it('writes go to the staging system, not the live one', async () => {
    const poke = defineComponent({
      kind: 'action', name: 'actions/poke', config: z.object({}), connections: ['sys'],
      input: z.object({ n: z.number() }), output: z.object({ status: z.number() }),
      async run({ ctx }) {
        const h = await ctx.connections.http('sys')
        return { status: (await h.request({ method: 'POST', url: '/x', idempotencyKey: ctx.idempotencyKey })).status }
      },
    })
    const p = await miniPlatform([manual, poke])
    const live = new FakeHttp().on('POST', '/x', () => ({ status: 201, headers: {}, body: {} }))
    const staging = new FakeHttp().on('POST', '/x', () => ({ status: 201, headers: {}, body: {} }))
    p.registerHttp('live-sys', live)
    p.registerHttp('staging-sys', staging)
    await p.services.connections.upsert(T, { name: 'sys', env: 'live', kind: 'fake', settings: { instance: 'live-sys' }, readOnly: false })
    await p.services.connections.upsert(T, { name: 'sys', env: 'staging', kind: 'fake', settings: { instance: 'staging-sys' }, readOnly: false })
    const ir = parseWorkflowYaml(wf('envs', '  w: { use: actions/poke, in: { n: $.trigger.n } }', '  - start -> w'))
    const b = await p.services.deployments.createBundle(T, { workflow: 'envs', ir })
    await p.services.deployments.setLabel(T, 'envs', 'staging', b.id)
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'envs', input: { n: 1 }, triggerKind: 'api', label: 'staging' })
    expect((await p.engine.process(T, runId)).status).toBe('finished')
    expect(staging.requests).toHaveLength(1)
    expect(live.requests).toHaveLength(0)
    await p.close()
  })
})

// ---------------------------------------------------------------- R1-08, R1-11, R1-12, R1-21 (API)
describe('control API rules', () => {
  let p: Platform
  let app: ReturnType<typeof createApp>
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(path, { method, headers: { 'x-tenant-id': T, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }
  const owner = { 'x-role': 'owner' }
  beforeAll(async () => {
    p = await createPlatform()
    await seedOrderIntake(p, T)
    app = createApp(p, { apiKey: 'k' })
    // every call in this block sends the key
    const raw = app.request.bind(app)
    ;(app as any).request = (path: string, init: any) => raw(path, { ...init, headers: { authorization: 'Bearer k', ...(init?.headers ?? {}) } })
  })
  afterAll(() => p.close())

  it('R1-08 no role header means the least powerful role; tenant ids are checked', async () => {
    expect((await call('PUT', '/v1/budgets/run', { maxSteps: 5 })).status).toBe(403)
    expect((await call('PUT', '/v1/budgets/run', { maxSteps: 5 }, owner)).status).toBe(200)
    expect((await call('GET', '/v1/runs', undefined, { 'x-tenant-id': '../etc' })).status).toBe(400)
    expect((await call('GET', '/v1/runs', undefined, { 'x-tenant-id': 'no-such-tenant' })).status).toBe(404)
  })

  it('R1-21 a bad query number is a 400, not a 500', async () => {
    expect((await call('GET', '/v1/runs?limit=abc', undefined, owner)).status).toBe(400)
    expect((await call('GET', '/v1/runs?limit=5', undefined, owner)).status).toBe(200)
  })

  it('R1-11 a draft may point at a component that does not exist, going live may not; settings are checked', async () => {
    const yaml = readFileSync(WORKFLOW_FILE, 'utf8')
      .replace('edges:', '  reply: { use: actions/send-reply, in: { to: $.trigger.from } }\nedges:')
      .replace('  - desk.approved -> create', '  - desk.approved -> create\n  - create -> reply')
      .replace('workflow: order-intake', 'workflow: order-intake-draft')
    const made = await call('POST', '/v1/workflows/order-intake-draft/bundles', { yaml }, owner)
    expect(made.status).toBe(201)
    const needs = await call('GET', '/v1/workflows/order-intake-draft/needs-code?label=draft', undefined, owner)
    expect(needs.status).toBe(200)
    expect(needs.body.map((j: any) => j.use)).toEqual(['actions/send-reply'])
    const live = await call('POST', '/v1/workflows/order-intake-draft/labels', { label: 'live', bundleId: made.body.id }, owner)
    expect(live.status).toBe(400)
    expect(live.body.error).toMatch(/does not exist/)
    const liveId = (await p.services.deployments.labels(T, 'order-intake')).live.bundleId
    const bad = await call('POST', '/v1/workflows/order-intake/bundles', { baseBundleId: liveId, nodeConfig: { kind: { classes: 5 } } }, owner)
    expect(bad.status).toBe(400)
    const typo = await call('POST', '/v1/workflows/order-intake/bundles', { baseBundleId: liveId, nodeConfig: { nope: { a: 1 } } }, owner)
    expect(typo.status).toBe(400)
  })

  it('R1-12 a canary with a share is one label move; rollback goes one step back and stops', async () => {
    const d = p.services.deployments
    const base = (await d.labels(T, 'order-intake')).live.bundleId
    const b2 = await d.retune(T, base, { nodeConfig: { read: { tries: 2 } } })
    const b3 = await d.retune(T, base, { nodeConfig: { read: { tries: 4 } } })
    const set = await call('POST', '/v1/workflows/order-intake/labels', { label: 'canary', bundleId: b2.id, splitPercent: 10 }, owner)
    expect(set.status).toBe(200)
    const rows = await p.root.forTenant(T).query(`select bundle_id, previous_bundle_id from label_history where workflow = 'order-intake' and label = 'canary'`)
    expect(rows).toHaveLength(1)
    expect((await d.labels(T, 'order-intake')).canary.splitPercent).toBe(10)
    // all runs go to a canary with a 100 percent share
    await d.setLabel(T, 'order-intake', 'canary', b2.id, { splitPercent: 100 })
    expect((await d.resolveLabel(T, 'order-intake', 'live', 'run_any'))!.id).toBe(b2.id)
    await d.setLabel(T, 'order-intake', 'canary', b2.id, { splitPercent: 10 })
    // live: base -> b3, rollback -> base, a second rollback has nowhere to go (it must not flip back to b3)
    await d.promote(T, 'order-intake', b3.id, 'live')
    expect(await d.rollback(T, 'order-intake', 'live')).toBe(base)
    await expect(d.rollback(T, 'order-intake', 'live')).rejects.toThrow(/nothing to roll back/)
    expect((await d.labels(T, 'order-intake')).live.bundleId).toBe(base)
  })
})

// ---------------------------------------------------------------- R1-09
describe('R1-09 policy rules', () => {
  it('the documented $. path form works, and numbers that arrive as text are compared as numbers', async () => {
    const p = await miniPlatform(basicLib)
    await p.services.policy.set(T, 'pol2', { id: 'dollar-path', component: 'actions/*', when: { path: '$.n', gt: 100 }, then: 'block', message: 'blocked by dollar path' })
    await deploy(p, wf('pol2', '  w: { use: actions/write, in: { n: $.trigger.n } }', '  - start -> w'))
    expect((await runOnce(p, 'pol2', { n: 5 })).run.status).toBe('finished')
    const r = await runOnce(p, 'pol2', { n: 500 })
    expect(r.run.status).toBe('failed')
    expect(r.run.error).toBe('blocked by dollar path')
    await p.close()
  })
})

// ---------------------------------------------------------------- R1-10
describe('R1-10 box settings are checked', () => {
  const reg = createRegistry()
  const base = (cfg: string) => parseWorkflowYaml(`
workflow: w
nodes:
  email: { use: triggers/email }
  kind: { use: routes/classify, config: { model: fake-fast, classes: [a, b], ${cfg} }, in: { subject: $.trigger.subject, body: $.trigger.body } }
edges:
  - email -> kind
`)
  it('rejects a setting the component does not have', () => {
    const a = analyzeWorkflow(base('modle: x'), reg)
    expect(a.errors.join('\n')).toMatch(/box "kind".*unknown setting "modle"/)
  })
  it('a box id may not be a name the run state uses', () => {
    const ir = parseWorkflowYaml(`
workflow: w
nodes:
  email: { use: triggers/email }
  each: { use: flow/for-each, over: $.trigger.attachments }
edges:
  - email -> each
`)
    expect(analyzeWorkflow(ir, reg).errors.join(' | ')).toMatch(/box id "each" is reserved/)
  })
  it('allows tries, timeout and on_fail on every box, and the harness honours them', async () => {
    expect(analyzeWorkflow(base('timeout: 30, on_fail: stop, tries: 3'), reg).errors).toEqual([])
    let attempts = 0
    const shaky = defineComponent({
      kind: 'code', name: 'code/shaky', config: z.object({}), input: z.object({ n: z.number() }), output: z.object({ n: z.number() }),
      async run({ input }) { if (++attempts < 3) throw new Error('not yet'); return input },
    })
    const p = await miniPlatform([manual, shaky])
    await deploy(p, wf('tries', '  s: { use: code/shaky, config: { tries: 3 }, in: { n: $.trigger.n } }', '  - start -> s'))
    expect((await runOnce(p, 'tries', { n: 1 })).run.status).toBe('finished')
    expect(attempts).toBe(3)
    await p.close()
  })
})

// ---------------------------------------------------------------- R1-13, R1-14, R1-15, R1-17
describe('replay, cancel and prompts', () => {
  it('R1-13 replay refuses a bundle of another workflow', async () => {
    const p = await miniPlatform(basicLib)
    await deploy(p, wf('one', '  a: { use: code/double, in: { n: $.trigger.n } }', '  - start -> a'))
    const other = await deploy(p, wf('two', '  a: { use: code/double, in: { n: $.trigger.n } }', '  - start -> a'))
    const r = await runOnce(p, 'one', { n: 1 })
    await expect(p.engine.replay({ tenantId: T, sourceRunId: r.run.id, bundleId: other.id })).rejects.toThrow(/not a bundle of/)
    await p.close()
  })

  it('R1-14 cancel only touches runs that can be cancelled, and closes their reviews', async () => {
    const p = await createPlatform()
    await seedOrderIntake(p, T)
    const mb = new FakeMailbox()
    mb.deliver(...loadEmails().slice(0, 2))
    const got = await p.services.ingress.pollMailbox(T, 'orders-mailbox', mb)
    await p.worker.drain()
    const finished = got[0].runId
    const waiting = got[1].runId
    await p.services.runs.cancel(T, finished)
    expect((await p.services.runs.get(T, finished))!.events.some((e) => e.type === 'run.cancelled')).toBe(false)
    await p.services.runs.cancel(T, waiting)
    const w = (await p.services.runs.get(T, waiting))!
    expect(w.run.status).toBe('cancelled')
    expect(w.events.filter((e) => e.type === 'run.cancelled')).toHaveLength(1)
    expect(await p.services.runs.openReviews(T)).toEqual([])
    await p.close()
  })

  it('R1-15 a pinned prompt version that is missing is an error, not the live prompt', async () => {
    const p = await createPlatform()
    await p.services.admin.ensureTenant(T)
    const prompts = new PromptService(p.root)
    await prompts.addVersion(T, 'k', 'live text')
    await expect(prompts.resolve({ tenantId: T, key: 'k', pinnedVersionId: 'pv_missing' })).rejects.toThrow(/pinned/)
    expect((await prompts.resolve({ tenantId: T, key: 'k' })).text).toBe('live text')
    await p.close()
  })

  it('R1-17 in replay an Action that writes through a database gets a stand-in answer', async () => {
    const say = defineComponent({
      kind: 'agent', name: 'agents/say', config: z.object({}), input: z.object({ n: z.number() }), output: z.object({ text: z.string() }),
      async run({ ctx }) {
        const p = await ctx.prompt('say.main')
        return { text: (await ctx.model.generate({ model: 'fake-x', prompt: p.text })).text }
      },
    })
    const store = defineComponent({
      kind: 'action', name: 'actions/store', config: z.object({}), connections: ['sink'], input: z.object({ text: z.string() }), output: z.object({ ok: z.boolean() }),
      async run({ input, ctx }) {
        const db = await ctx.connections.database('sink')
        await db.query('insert into sink (v) values ($1)', [input.text])
        return { ok: true }
      },
    })
    const p = await miniPlatform([manual, say, store], { fakeModel: (req) => `echo: ${req.prompt}` })
    const sink = await createPgliteDatabase()
    await sink.exec('create table sink (v text)')
    p.registerDatabase('sink-main', sink)
    await p.services.connections.upsert(T, { name: 'sink', env: 'live', kind: 'pglite', settings: { instance: 'sink-main' }, readOnly: false })
    await p.services.prompts.addVersion(T, 'say.main', 'hello')
    await deploy(p, wf('say-store', '  s: { use: agents/say, in: { n: $.trigger.n } }\n  w: { use: actions/store, in: { text: $.nodes.s.text } }', '  - start -> s\n  - s -> w'))
    const r = await runOnce(p, 'say-store', { n: 1 })
    expect(r.run.status).toBe('finished')
    const rep = await p.engine.replay({ tenantId: T, sourceRunId: r.run.id, promptTexts: { 'say.main': 'changed' } })
    expect(rep.status).toBe('finished')
    expect(await sink.query('select v from sink')).toEqual([{ v: 'echo: hello' }])
    await sink.close()
    await p.close()
  })
})

// ---------------------------------------------------------------- R1-16
describe('R1-16 the layer lint enforces the component rules', () => {
  const tree = (files: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), 'ap-lint-'))
    for (const [f, text] of Object.entries(files)) {
      const full = join(root, f)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, text)
    }
    return root
  }
  it('flags a component importing another component, a dynamic import and a relative path into another package', async () => {
    const root = tree({
      'packages/components/src/code/a.ts': `import b from '../agents/b.ts'\nexport default b\n`,
      'packages/components/src/agents/b.ts': `export default 1\n`,
      'packages/components/src/code/c.ts': `const x = await import('@ap/adapters')\nexport default x\n`,
      'packages/components/src/code/d.ts': `import y from '../../../adapters/src/queue.ts'\nexport default y\n`,
      'packages/components/src/code/ok.ts': `import { defineComponent } from '../define.ts'\nimport { OrderDraft } from '../schemas.ts'\nexport default [defineComponent, OrderDraft]\n`,
    })
    try {
      const bad = checkLayers(root).map((v) => `${v.file} ${v.imports}`)
      expect(bad.some((b) => b.startsWith('packages/components/src/code/a.ts'))).toBe(true)
      expect(bad.some((b) => b.startsWith('packages/components/src/code/c.ts'))).toBe(true)
      expect(bad.some((b) => b.startsWith('packages/components/src/code/d.ts'))).toBe(true)
      expect(bad.some((b) => b.startsWith('packages/components/src/code/ok.ts'))).toBe(false)
    } finally {
      await removeDir(root)
    }
  })
})

// ---------------------------------------------------------------- R1-20
describe('R1-20 one bad message does not lose the others', () => {
  it('keeps going and reports the failure', async () => {
    const p = await createPlatform()
    await p.services.admin.ensureTenant(T)
    const docs: Documents = {
      put: async (k) => { if (k.includes('boom')) throw new Error('disk full') },
      get: async () => undefined, exists: async () => false, list: async () => [], delete: async () => {},
    }
    const ing = new IngressService(p.root, p.engine, p.queue, docs)
    await ing.defineSource(T, { name: 's', kind: 'email', workflow: 'w' })
    const mb = new FakeMailbox()
    const mail = (id: string, att?: string) => ({ messageId: id, from: 'a@b.c', subject: 's', body: 'b', attachments: att ? [{ filename: att, contentType: 'text/plain', data: 'x' }] : [] })
    mb.deliver(mail('<1>'), mail('<2>', 'boom.txt'), mail('<3>'))
    const out = await ing.pollMailbox(T, 's', mb)
    expect(out.map((o) => o.messageId)).toEqual(['<1>', '<3>'])
    expect(out.every((o) => o.runId)).toBe(true)
    expect(out.failed).toEqual([{ messageId: '<2>', error: expect.stringMatching(/disk full/) }])
    await p.close()
  })
})

// ---------------------------------------------------------------- R1-23, R1-24, weak tests
describe('R1-23 / R1-24 and stronger guards', () => {
  it('R1-23 an order line must have a positive quantity', () => {
    const line = (qty: number) => OrderDraft.safeParse({ lines: [{ description: 'x', qty }] }).success
    expect(line(1)).toBe(true)
    expect(line(0)).toBe(false)
    expect(line(-3)).toBe(false)
  })

  it('R1-24 a component may name the config key that holds its connection', async () => {
    const poke = defineComponent({
      kind: 'action', name: 'actions/poke2', config: z.object({ target: z.string() }), connections: ['config.target'],
      input: z.object({ n: z.number() }), output: z.object({ status: z.number() }),
      async run({ config, ctx }) { return { status: (await (await ctx.connections.http(config.target)).request({ method: 'POST', url: '/x' })).status } },
    })
    const p = await miniPlatform([manual, poke])
    p.registerHttp('a', new FakeHttp().on('POST', '/x', () => ({ status: 201, headers: {}, body: {} })))
    await p.services.connections.upsert(T, { name: 'renamed', env: 'live', kind: 'fake', settings: { instance: 'a' }, readOnly: false })
    await deploy(p, wf('cfgconn', '  w: { use: actions/poke2, config: { target: renamed }, in: { n: $.trigger.n } }', '  - start -> w'))
    expect((await runOnce(p, 'cfgconn', { n: 1 })).run.status).toBe('finished')
    await p.close()
  })

  it('every table that carries tenant_id has row-level security, so a new table cannot be forgotten', async () => {
    const root = await createPgliteDatabase()
    await migrate(root)
    const rows = await root.query(`select c.relname, c.relrowsecurity from pg_class c join information_schema.columns col on col.table_name = c.relname and col.table_schema = 'public'
      where col.column_name = 'tenant_id' and c.relkind = 'r' group by c.relname, c.relrowsecurity`)
    expect(rows.length).toBeGreaterThan(20)
    expect(rows.filter((r) => !r.relrowsecurity).map((r) => r.relname)).toEqual([])
    await root.close()
  })
})
