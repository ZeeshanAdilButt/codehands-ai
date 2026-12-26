import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { FakeBroker, FakeMailbox, FixedClock, createPgliteDatabase } from '@ap/adapters'
import { createSqlDatabase, type SqlDriver } from '@ap/connectors'
import { BudgetService, ConnectionService, MonitoringService, isReadOnlySql, readOnlyDatabase, scoreOutput, Worker } from '@ap/services'
import { MemoryVault } from '@ap/adapters'
import { createPlatform, seedOrderIntake, loadEmails, type Platform } from '@ap/control-api'

const T = 'demo-shop'
let p: Platform
let seed: Awaited<ReturnType<typeof seedOrderIntake>>
const emails = loadEmails()

beforeAll(async () => {
  p = await createPlatform()
  seed = await seedOrderIntake(p, T)
})
afterAll(() => p.close())

describe('read-only connections', () => {
  it('lets reads through and refuses everything that could write', () => {
    for (const ok of ['select * from products', 'SELECT 1; select 2', "with x as (select 1) select * from x", "select 'insert into x' as t", 'explain select 1', '-- hi\nselect 1']) expect(isReadOnlySql(ok), ok).toBe(true)
    for (const bad of ['insert into x values (1)', 'update x set a = 1', 'delete from x', 'drop table x', 'select 1; drop table x', 'with d as (delete from x returning *) select * from d', 'select * from x for update', 'select * into y from x', 'create table z(a int)', 'truncate x', 'set role postgres', 'copy x to stdout', '', 'grant all on x to y', 'call f()', 'do $$ begin end $$']) expect(isReadOnlySql(bad), bad).toBe(false)
  })

  it('a read-only handle refuses a write and the database itself would too', async () => {
    const db = await createPgliteDatabase()
    await db.exec('create table x (a int); insert into x values (1)')
    const ro = readOnlyDatabase('erp', db)
    expect(await ro.query('select a from x')).toEqual([{ a: 1 }])
    await expect(ro.query('insert into x values (2)')).rejects.toThrow(/read-only/)
    await expect(ro.exec('drop table x')).rejects.toThrow(/read-only/)
    expect(() => ro.transaction(async () => {})).toThrow(/read-only/)
    // defence in depth: even a statement that slipped past the parser is stopped by a read-only transaction
    await expect(db.transaction(async (tx) => { await tx.exec('set transaction read only'); await tx.query('insert into x values (3)') })).rejects.toThrow()
    expect(await db.query('select count(*)::int as n from x')).toEqual([{ n: 1 }])
    await db.close()
  })

  it.each(['postgres', 'mysql', 'mssql'] as const)('a read-only %s connection answers reads and refuses writes, as a box uses it', async (dialect) => {
    const sent: { sql: string; readOnly: boolean }[] = []
    const driver: SqlDriver = {
      dialect,
      withTransaction: (o, fn) => fn({ run: async (sql) => (sent.push({ sql, readOnly: o.readOnly }), [{ ok: 1 }]) }),
      close: async () => {},
    }
    const cs = new ConnectionService(p.root, new MemoryVault(), { database: { sql: async () => createSqlDatabase(driver) }, http: {} })
    await cs.upsert(T, { name: dialect, env: 'live', kind: 'sql', settings: {}, readOnly: true })
    const db = await cs.database(T, dialect, 'live')
    expect(await db.query('select 1 as ok')).toEqual([{ ok: 1 }])
    await expect(db.query('delete from orders')).rejects.toThrow(/read-only/)
    await expect(db.exec('drop table orders')).rejects.toThrow(/read-only/)
    expect(() => db.transaction(async () => {})).toThrow(/read-only/)
    expect(sent).toEqual([{ sql: 'select 1 as ok', readOnly: true }])
  })
  it('keeps secrets out of rows, fetches them from the vault, rate limits, and dry-runs staging writes', async () => {
    const clock = new FixedClock(new Date('2026-01-01T00:00:00Z'))
    const target = await createPgliteDatabase()
    await target.exec('create table x (a int)')
    const vault = new MemoryVault({ AP_CONNECTION_ERP: 'secret-value' })
    let seen: string | undefined
    const cs = new ConnectionService(p.root, vault, { database: { mem: async (c) => ((seen = c.secret), target) }, http: {} }, clock)
    await cs.upsert(T, { name: 'rl', env: 'live', kind: 'mem', settings: {}, readOnly: true, secretRef: 'AP_CONNECTION_ERP', rateLimitPerMin: 2 })
    await cs.upsert(T, { name: 'rl', env: 'staging', kind: 'mem', settings: { dryRunWrites: true }, readOnly: true })
    await expect(cs.upsert(T, { name: 'bad', env: 'live', kind: 'mem', settings: {}, readOnly: true, secretRef: 'pw=hunter2' })).rejects.toThrow(/name in the vault/)
    const db = await cs.database(T, 'rl', 'live')
    expect(seen).toBe('secret-value')
    await db.query('select 1')
    await db.query('select 1')
    await expect(db.query('select 1')).rejects.toThrow(/over its limit of 2 calls a minute/)
    clock.advance(61_000)
    await db.query('select 1')
    const stg = await cs.database(T, 'rl', 'staging')
    expect(await stg.query('insert into x values (1)')).toEqual([])
    expect((await target.query('select count(*)::int as n from x'))[0].n).toBe(0)
    const listed = JSON.stringify(await cs.list(T))
    expect(listed).not.toContain('secret-value')
    expect((await cs.list(T)).find((c) => c.name === 'rl' && c.env === 'live')!.secretSet).toBe(true)
    await expect(cs.database(T, 'nope', 'live')).rejects.toThrow(/no connection/)
    await target.close()
  })
})

describe('prompt store', () => {
  it('versions are immutable, labels move, a bundle keeps its version, layers and memories are added', async () => {
    const t = 'prompt-t'
    await p.services.admin.ensureTenant(t)
    const pr = p.services.prompts
    const v1 = await pr.addVersion(t, 'greet', 'Hello {{name}}', { by: 'a' })
    const v2 = await pr.addVersion(t, 'greet', 'Hi {{name}}', { by: 'b' })
    expect([v1.version, v2.version]).toEqual([1, 2])
    let vs = await pr.versions(t, 'greet')
    expect(vs.find((v) => v.version === 1)!.labels).toEqual(['live'])
    expect(vs.find((v) => v.version === 2)!.labels).toEqual(['draft'])
    expect((await pr.resolve({ tenantId: t, key: 'greet', vars: { name: 'Zed' } })).text).toBe('Hello Zed')
    await pr.setLabel(t, 'greet', 'live', 2, 'owner')
    expect((await pr.resolve({ tenantId: t, key: 'greet', vars: { name: 'Zed' } })).text).toBe('Hi Zed')
    // a run pinned to version 1 keeps getting version 1 after live moved
    const pinned = await pr.resolve({ tenantId: t, key: 'greet', vars: { name: 'Zed' }, pinnedVersionId: v1.id })
    expect(pinned.text).toBe('Hello Zed')
    expect(pinned.versions).toEqual([v1.id])
    // customer layer
    await pr.setLayer(t, 'greet', 'acme', 'Always be formal.')
    const layered = await pr.resolve({ tenantId: t, key: 'greet', vars: { name: 'Zed' }, customer: 'acme' })
    expect(layered.text).toContain('Always be formal.')
    expect(layered.versions).toHaveLength(2)
    expect((await pr.resolve({ tenantId: t, key: 'greet', vars: { name: 'Zed' }, customer: 'other' })).text).toBe('Hi Zed')
    // approved memory only
    const m = await p.services.memory.propose(t, { scope: 'global', text: 'Never say sorry.' })
    expect((await pr.resolve({ tenantId: t, key: 'greet' })).memoryIds).toEqual([])
    await p.services.memory.approve(t, m, 'owner')
    const withMem = await pr.resolve({ tenantId: t, key: 'greet' })
    expect(withMem.memoryIds).toEqual([m])
    expect(withMem.text).toContain('Never say sorry.')
    // override text (replay with a changed prompt)
    expect((await pr.resolve({ tenantId: t, key: 'greet', overrideText: 'Yo' })).versions[0]).toBe('override')
    // the snapshot a bundle freezes
    expect(await pr.snapshot(t)).toEqual({ greet: v2.id })
    vs = await pr.versions(t, 'greet')
    expect(vs).toHaveLength(2)
    await expect(pr.resolve({ tenantId: t, key: 'missing' })).rejects.toThrow(/does not exist/)
  })
})

describe('memory with scope and approval', () => {
  it('applies by scope, counts uses, honours the limit and the end date', async () => {
    const t = 'mem-t'
    await p.services.admin.ensureTenant(t)
    const m = p.services.memory
    const g = await m.propose(t, { scope: 'global', text: 'global fact' })
    const w = await m.propose(t, { scope: 'workflow', scopeRef: 'order-intake', text: 'workflow fact' })
    const n = await m.propose(t, { scope: 'node', scopeRef: 'order-intake/read', text: 'node fact' })
    const c = await m.propose(t, { scope: 'customer', scopeRef: 'acme', text: 'customer fact' })
    expect(await m.forPrompt(t, { workflow: 'order-intake', nodeId: 'read', customer: 'acme' })).toHaveLength(0) // nothing approved yet
    for (const id of [g, w, n, c]) await m.approve(t, id, 'owner')
    const texts = (x: { text: string }[]) => x.map((y) => y.text).sort()
    expect(texts(await m.forPrompt(t, { workflow: 'order-intake', nodeId: 'read', customer: 'acme' }))).toEqual(['customer fact', 'global fact', 'node fact', 'workflow fact'])
    expect(texts(await m.forPrompt(t, { workflow: 'order-intake', nodeId: 'verify', customer: 'zed' }))).toEqual(['global fact', 'workflow fact'])
    expect(texts(await m.forPrompt(t, { workflow: 'other' }))).toEqual(['global fact'])
    expect((await m.list(t, 'approved')).find((x) => x.id === g)!.uses).toBe(3)
    await m.setStatus(t, g, 'retired', 'owner')
    expect(texts(await m.forPrompt(t, { workflow: 'other' }))).toEqual([])
    const limited = new (m.constructor as any)(p.root, { limit: 1 })
    expect(await limited.forPrompt(t, { workflow: 'order-intake', nodeId: 'read', customer: 'acme' })).toHaveLength(1)
    await expect(m.setStatus(t, 'nope', 'approved', 'x')).rejects.toThrow(/not found/)
  })
})

describe('deployments: bundles, labels, rollback, pinning', () => {
  it('moves labels, gates on test score, rolls back, and keeps a waiting run on its own bundle', async () => {
    const d = p.services.deployments
    const liveA = (await d.labels(T, 'order-intake')).live.bundleId
    // a run that will wait for review on bundle A
    const mb = new FakeMailbox()
    mb.deliver({ ...emails[1], messageId: '<pin-1@x>' })
    const [{ runId }] = await p.services.ingress.pollMailbox(T, 'orders-mailbox', mb)
    await p.worker.drain()
    expect((await p.services.runs.get(T, runId))!.run.status).toBe('waiting')
    expect((await p.services.runs.get(T, runId))!.run.bundleId).toBe(liveA)
    // a tuning change is a new bundle, same workflow and code
    const B = await d.retune(T, liveA, { nodeConfig: { safe: { checks: ['total under 5'] } } }, 'owner')
    expect(B.ir).toEqual((await d.get(T, liveA))!.ir)
    await expect(d.promote(T, 'order-intake', B.id, 'live', { minScore: 0.5 })).rejects.toThrow(/no test score/)
    await d.setTestScore(T, B.id, 0.4)
    await expect(d.promote(T, 'order-intake', B.id, 'live', { minScore: 0.5 })).rejects.toThrow(/below the required/)
    await d.promote(T, 'order-intake', B.id, 'live', { by: 'owner' })
    expect((await d.labels(T, 'order-intake')).live.bundleId).toBe(B.id)
    // answer the review: the run finishes on A even though live is B now
    const open = (await p.services.runs.openReviews(T)).find((r) => r.runId === runId)!
    await p.services.runs.answerReview(T, open.id, { decision: 'approved', by: 'dana', changes: { lines: (open.data as any).lines.filter((l: any) => l.found) } })
    await p.worker.drain()
    const done = (await p.services.runs.get(T, runId))!
    expect(done.run.status).toBe('finished')
    expect(done.run.bundleId).toBe(liveA)
    // new runs go to B
    const mb2 = new FakeMailbox()
    mb2.deliver({ ...emails[0], messageId: '<pin-2@x>' })
    const [{ runId: r2 }] = await p.services.ingress.pollMailbox(T, 'orders-mailbox', mb2)
    await p.worker.drain()
    expect((await p.services.runs.get(T, r2))!.run.bundleId).toBe(B.id)
    // rollback moves live back
    // the same bundle set live a second time (a stale page, a retried request) does not become its own previous one
    await d.setLabel(T, 'order-intake', 'live', B.id, { by: 'owner' })
    expect(await d.rollback(T, 'order-intake', 'live', 'owner')).toBe(liveA)
    expect((await d.labels(T, 'order-intake')).live.bundleId).toBe(liveA)
    await expect(d.rollback(T, 'order-intake', 'staging')).rejects.toThrow(/nothing to roll back/)
    const audit = (await p.services.admin.audit(T)).map((a) => a.action)
    expect(audit).toEqual(expect.arrayContaining(['rollback', 'label.live', 'bundle.created']))
  })

  it('sends a share of live runs to the canary bundle', async () => {
    const d = p.services.deployments
    const live = (await d.labels(T, 'order-intake')).live.bundleId
    const canary = await d.retune(T, live, {}, 'owner')
    await d.setLabel(T, 'order-intake', 'canary', canary.id, { splitPercent: 50 })
    let toCanary = 0
    for (let i = 0; i < 40; i++) if ((await d.resolveLabel(T, 'order-intake', 'live', `run_${i}`))!.id === canary.id) toCanary++
    expect(toCanary).toBeGreaterThan(8)
    expect(toCanary).toBeLessThan(32)
    await p.root.forTenant(T).query(`delete from bundle_labels where label = 'canary'`)
  })
})

describe('budgets', () => {
  it('reads defaults, per-workflow rows and tenant usage', async () => {
    const t = 'budget-t'
    await p.services.admin.ensureTenant(t)
    const b = new BudgetService(p.root, new FixedClock(new Date('2026-03-04T10:00:00Z')))
    expect(await b.runLimits(t, 'w')).toEqual({})
    await b.set(t, 'run', { maxCostUsd: 1 })
    await b.set(t, 'run', { scopeRef: 'w', maxCostUsd: 2, maxSteps: 9 })
    expect(await b.runLimits(t, 'w')).toMatchObject({ maxCostUsd: 2, maxSteps: 9 })
    expect(await b.runLimits(t, 'other')).toMatchObject({ maxCostUsd: 1 })
    await b.set(t, 'tenant-day', { maxTokens: 100 })
    await b.checkTenant(t)
    await b.record(t, { costUsd: 0.5, tokens: 150, runs: 1 })
    await expect(b.checkTenant(t)).rejects.toThrow(/daily limit/)
    expect(await b.usageToday(t)).toEqual({ costUsd: 0.5, tokens: 150, runs: 1 })
    const tomorrow = new BudgetService(p.root, new FixedClock(new Date('2026-03-05T10:00:00Z')))
    await tomorrow.checkTenant(t) // a new day starts at zero
  })
})

describe('run queue', () => {
  it('dedupes, hands each message to one worker, limits a tenant, retries, gives up, and reclaims stale work', async () => {
    const q = p.queue
    const name = 'q-test'
    const a = await q.enqueue({ tenantId: T, queue: name, payload: { n: 1 }, dedupeKey: 'k1' })
    const dup = await q.enqueue({ tenantId: T, queue: name, payload: { n: 1 }, dedupeKey: 'k1' })
    expect(dup).toEqual({ id: a.id, deduped: true })
    for (let i = 2; i <= 7; i++) await q.enqueue({ tenantId: T, queue: name, payload: { n: i } })
    const claimed = await Promise.all([q.claim(name), q.claim(name), q.claim(name)])
    expect(new Set(claimed.map((c) => c!.id)).size).toBe(3)
    // default limit is 4 active per tenant and queue
    const fourth = await q.claim(name)
    expect(fourth).toBeTruthy()
    expect(await q.claim(name)).toBeUndefined()
    await q.complete(fourth!.id)
    expect(await q.claim(name)).toBeTruthy()
    // retry then give up (a failed message goes to the back of the line, so use its own queue)
    const rq = 'q-retry'
    const one = await q.enqueue({ tenantId: T, queue: rq, payload: {} })
    const c1 = await q.claim(rq)
    expect(c1!.attempts).toBe(1)
    await q.fail(one.id, 'x')
    const c2 = await q.claim(rq)
    expect([c2!.id, c2!.attempts]).toEqual([one.id, 2])
    await q.fail(one.id, 'x')
    // the platform gives a message five tries
    for (let attempt = 3; attempt <= 4; attempt++) {
      expect((await q.claim(rq))!.attempts).toBe(attempt)
      await q.fail(one.id, 'x')
    }
    expect((await q.claim(rq))!.attempts).toBe(5)
    await q.fail(one.id, 'final')
    expect((await q.stats(rq)).failed).toBe(1)
    expect(await q.claim(rq)).toBeUndefined()
    // a dead worker: its message is taken back after the stale time
    await p.root.query(`update queue_messages set locked_at = now() - interval '1 hour' where queue = $1 and status = 'active'`, [name])
    expect(await q.claim(name)).toBeTruthy()
  })

  it('a worker retries a failing job and marks the run failed when attempts run out', async () => {
    const failed: string[] = []
    const engine = { process: async () => { throw new Error('db down') }, markFailed: async (_t: string, id: string, e: string) => void failed.push(`${id}:${e}`) }
    await p.queue.enqueue({ tenantId: T, queue: 'runs', payload: { type: 'start', runId: 'run_fake' }, dedupeKey: 'w-fail' })
    const w = new Worker(p.queue, engine as any, { retryInMs: 0 })
    expect(await w.drain()).toBe(5)
    expect(failed).toEqual(['run_fake:worker gave up: db down'])
  })
})

describe('ingress with dedupe keys', () => {
  it('starts one run per webhook request id, API request id, email Message-ID and queue message id', async () => {
    const i = p.services.ingress
    await i.defineSource(T, { name: 'hook', kind: 'webhook', workflow: 'order-intake' })
    const body = { messageId: '<hook1>', from: 'a@b.c', subject: 'x', body: 'y' }
    const w1 = await i.webhook(T, 'hook', body, { 'x-request-id': 'r1' })
    const w2 = await i.webhook(T, 'hook', { ...body, subject: 'changed' }, { 'x-request-id': 'r1' })
    const w3 = await i.webhook(T, 'hook', body, { 'x-request-id': 'r2' })
    expect(w2).toEqual({ runId: w1.runId, deduped: true })
    expect(w3.deduped).toBe(false)
    const w4 = await i.webhook(T, 'hook', body)
    const w5 = await i.webhook(T, 'hook', body)
    expect(w5.runId).toBe(w4.runId) // no id: the body hash is the key
    const a1 = await i.api(T, 'order-intake', body, { requestId: 'api-1' })
    const a2 = await i.api(T, 'order-intake', body, { requestId: 'api-1' })
    const a3 = await i.api(T, 'order-intake', body)
    const a4 = await i.api(T, 'order-intake', body)
    expect(a2.runId).toBe(a1.runId)
    expect(a3.runId).not.toBe(a4.runId)
    // email: redelivery of the same Message-ID, attachments stored once
    const mb = new FakeMailbox(true)
    mb.deliver({ ...emails[0], messageId: '<dupe@x>' })
    const first = await i.pollMailbox(T, 'orders-mailbox', mb)
    const second = await i.pollMailbox(T, 'orders-mailbox', mb)
    expect(first[0].deduped).toBe(false)
    expect(second[0]).toMatchObject({ runId: first[0].runId, deduped: true })
    const run = (await p.services.runs.get(T, first[0].runId))!
    expect(run.run.input.attachments[0].ref).toMatch(new RegExp(`^${T}/mail/`))
    expect(await p.documents.exists(run.run.input.attachments[0].ref)).toBe(true)
    // RabbitMQ stand-in: a redelivered message id does not start a second run
    await i.defineSource(T, { name: 'amqp', kind: 'rabbitmq', workflow: 'order-intake' })
    const broker = new FakeBroker()
    await i.consume(T, 'amqp', broker, 'orders')
    const before = (await p.services.runs.list(T, { limit: 200 })).length
    await broker.publish('orders', body, 'msg-1')
    await broker.publish('orders', body, 'msg-1')
    await broker.publish('orders', body, 'msg-2')
    expect((await p.services.runs.list(T, { limit: 200 })).length).toBe(before + 2)
    await expect(i.webhook(T, 'missing', {})).rejects.toThrow(/no ingress source/)
    await p.worker.drain()
  })
})

describe('test sets and scoring', () => {
  it('scores field by field', () => {
    expect(scoreOutput({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 2 } }).score).toBe(1)
    const r = scoreOutput({ a: 1, b: { c: 2 }, d: [1, 2] }, { a: 1, b: { c: 3 }, d: [1, 2] })
    expect(r.misses).toEqual(['b.c'])
    expect(r.score).toBeCloseTo(3 / 4)
    expect(scoreOutput({ a: 1 }, null).score).toBe(0)
  })

  it('refuses unfinished runs and empty expectations', async () => {
    const t = p.services.tests
    const open = (await p.services.runs.list(T, { status: 'waiting' }))[0]
    if (open) await expect(t.createCaseFromRun(T, open.id, { name: 'x' })).rejects.toThrow(/only a finished run/)
    const done = (await p.services.runs.list(T, { status: 'finished' }))[0]
    await expect(t.createCaseFromRun(T, done.id, { name: 'x', pick: () => ({}) })).rejects.toThrow(/no fields to compare/)
  })

  it('scores a bundle by replay: the same prompt scores 1, a worse prompt scores lower', async () => {
    const t = p.services.tests
    const finished = (await p.services.runs.list(T, { status: 'finished', workflow: 'order-intake' })).filter((r) => r.mode === 'live')
    const clean = (await p.services.runs.get(T, finished.find((r) => r.trigger === 'email')!.id))!
    const pick = (o: any) => o.nodes.each_file.items.map((i: any) => ({ read: i.nodes.read, verify: i.nodes.verify }))
    await t.createCaseFromRun(T, clean.run.id, { name: 'a clean order', pick })
    const d = p.services.deployments
    const live = (await d.labels(T, 'order-intake')).live.bundleId
    const same = await t.scoreBundle(T, 'order-intake', live, { pick })
    expect(same.score).toBe(1)
    const base = (await p.services.prompts.versions(T, 'read-order.main'))[0].text
    const v = await p.services.prompts.addVersion(T, 'read-order.main', base + '\nQuantities are in boxes of 10.', { by: 'x' })
    const worse = await d.retune(T, live, { prompts: { 'read-order.main': v.id } })
    const scored = await t.scoreBundle(T, 'order-intake', worse.id, { pick })
    expect(scored.score!).toBeLessThan(1)
    expect((await d.get(T, worse.id))!.testScore).toBe(scored.score)
    expect((await t.cases(T, 'order-intake'))[0].lastScore).toBe(scored.score)
    expect((await t.resultsFor(T, worse.id))).toHaveLength(1)
  })
})

describe('monitoring rollups and alerts', () => {
  it('keeps per-box per-hour numbers from events, and leaves replay runs out', async () => {
    const m = p.services.monitoring
    const rows = await m.byBox(T, { workflow: 'order-intake' })
    const read = rows.filter((r) => r.nodeId === 'read')
    expect(read.reduce((a, r) => a + r.ok, 0)).toBeGreaterThanOrEqual(3)
    expect(read.reduce((a, r) => a + r.retries, 0)).toBeGreaterThanOrEqual(0)
    expect(read.every((r) => /:00:00\.000Z$/.test(r.hour))).toBe(true)
    const live = (await p.services.runs.list(T, { workflow: 'order-intake', mode: 'live', limit: 500 })).length
    const sum = await m.workflowSummary(T, 'order-intake')
    expect(sum.runs).toBe(live)
    const day = await m.byBox(T, { workflow: 'order-intake', bucket: 'day' })
    expect(day.length).toBeLessThanOrEqual(rows.length)
  })

  it('alerts on a review that waits too long', async () => {
    const t = 'alert-t'
    await p.services.admin.ensureTenant(t)
    await p.root.forTenant(t).query(`insert into reviews (id, tenant_id, run_id, node_id, workflow, status, asked_at) values ('r1', $1, 'run1', 'desk', 'w', 'asked', now() - interval '2 days')`, [t])
    const alerts = await new MonitoringService(p.root).alerts(t)
    expect(alerts).toEqual([{ type: 'review_waiting', workflow: 'w', message: '1 review(s) waiting more than 24 hours' }])
  })

  it('alerts when the live bundle succeeds less than the previous one', async () => {
    const t = 'drop-t'
    await p.services.admin.ensureTenant(t)
    const db = p.root.forTenant(t)
    const ins = (id: string, b: string, st: string) => db.query(`insert into runs (id, tenant_id, workflow, bundle_id, status, mode) values ($1,$2,'w',$3,$4,'live')`, [id, t, b, st])
    for (let i = 0; i < 6; i++) await ins(`a${i}`, 'bA', 'finished')
    for (let i = 0; i < 6; i++) await ins(`b${i}`, 'bB', i < 3 ? 'finished' : 'failed')
    await db.query(`insert into bundle_labels (tenant_id, workflow, label, bundle_id) values ($1,'w','live','bB')`, [t])
    await db.query(`insert into label_history (tenant_id, workflow, label, bundle_id, previous_bundle_id) values ($1,'w','live','bB','bA')`, [t])
    const alerts = await new MonitoringService(p.root).alerts(t)
    expect(alerts.map((a) => a.type)).toEqual(['success_rate_drop'])
  })
})

describe('tenant isolation through the services', () => {
  it('another tenant cannot see runs, prompts, reviews or connections', async () => {
    await p.services.admin.ensureTenant('other')
    const run = (await p.services.runs.list(T))[0]
    expect(await p.services.runs.get('other', run.id)).toBeUndefined()
    expect(await p.services.runs.list('other')).toEqual([])
    expect(await p.services.prompts.list('other')).toEqual([])
    expect(await p.services.runs.openReviews('other')).toEqual([])
    expect(await p.services.connections.list('other')).toEqual([])
    await expect(p.services.runs.answerReview('other', (await p.services.runs.openReviews(T))[0]?.id ?? 'x', { decision: 'approved' })).rejects.toThrow(/not found/)
    // and the database refuses a row written under the wrong tenant
    await expect(p.root.forTenant('other').query(`insert into prompts (tenant_id, key) values ('${T}', 'sneak')`)).rejects.toThrow()
  })
})

describe('retention', () => {
  it('removes payloads after 30 days, keeps test-set runs for 90, keeps the summary, blocks replay of a purged run', async () => {
    const db = p.root.forTenant(T)
    const done = (await p.services.runs.list(T, { status: 'finished', mode: 'live', limit: 500 }))
    const cased = (await p.services.tests.cases(T, 'order-intake'))[0]
    const plain = done.find((r) => r.id !== cased.sourceRunId)!
    for (const id of [plain.id, cased.sourceRunId]) await db.query(`update runs set finished_at = now() - interval '40 days' where id = $1`, [id])
    const before = (await p.services.runs.get(T, plain.id))!
    expect(before.run.input).toBeTruthy()
    const r = await p.services.retention.purge(T)
    expect(r.runs).toBeGreaterThanOrEqual(1)
    const after = (await p.services.runs.get(T, plain.id))!
    expect(after.run.input).toBeNull()
    expect(after.run.output).toBeNull()
    expect(after.run.costUsd).toBe(before.run.costUsd)
    expect(after.nodes.length).toBe(before.nodes.length)
    expect(after.nodes.every((n) => n.output === null)).toBe(true)
    expect(after.events.length).toBe(before.events.length)
    await expect(p.engine.replay({ tenantId: T, sourceRunId: plain.id })).rejects.toThrow(/purged/)
    // the run behind a test case is still whole at 40 days
    expect((await p.services.runs.get(T, cased.sourceRunId))!.run.input).toBeTruthy()
    await db.query(`update runs set finished_at = now() - interval '100 days' where id = $1`, [cased.sourceRunId])
    expect((await p.services.retention.purge(T)).runs).toBeGreaterThanOrEqual(1)
    expect((await p.services.retention.purge(T)).runs).toBe(0) // safe to run twice
  })
})
