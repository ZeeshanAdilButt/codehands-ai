import { describe, it, expect } from 'vitest'
import { join } from 'node:path'
import type { Database, DatabaseRoot } from '@ap/ports'
import { FakeMailbox } from '@ap/adapters'
import { orderIntakeModel } from '@ap/components'
import { removeDir, tempDir } from './tmp.ts'
import { createPlatform, seedOrderIntake, registerDemoSystems, loadEmails } from '@ap/control-api'

const T = 'demo-shop'

/** Counts every query that reaches the ERP database. */
function counting(db: Database, counter: { n: number }): Database {
  return {
    query: (s, p) => (counter.n++, db.query(s, p)),
    exec: (s) => (counter.n++, db.exec(s)),
    transaction: (fn) => db.transaction(fn),
  }
}

describe('phase 0 proof 4: a Review pause survives a worker restart', () => {
  it('stops, the process goes away, a new one resumes from the checkpoint', async () => {
    const dir = tempDir('ap-restart-')
    const toClose: { close(): Promise<void> }[] = []
    let database: DatabaseRoot | undefined
    try {
      // process A: receives the email, runs until the review, then "dies"
      const a = await createPlatform({ documentsDir: join(dir, 'files') })
      database = a.root
      toClose.push(a)
      await seedOrderIntake(a, T)
      const mb = new FakeMailbox()
      mb.deliver(loadEmails()[1]) // unknown product -> review
      const [{ runId }] = await a.services.ingress.pollMailbox(T, 'orders-mailbox', mb)
      await a.worker.drain()
      expect((await a.services.runs.get(T, runId))!.run.status).toBe('waiting')
      const modelCallsBefore = a.fake.calls.length
      expect(modelCallsBefore).toBeGreaterThan(0)
      // "the process goes away": process A is never used again. Process B is a new platform (new engine, new caches,
      // new checkpointer, nothing in memory) on the same database. The database stays open, not reopened from a folder:
      // creating a second embedded database made this test time out on a busy machine, and reopening a data folder is
      // what tests/adapters.test.ts covers.
      toClose.pop()

      // process B: same database, nothing in memory. The person answers; the run continues.
      const b = await createPlatform({ database: database!, documentsDir: join(dir, 'files') })
      toClose.push(b)
      const { erpApi } = await registerDemoSystems(b)
      const open = await b.services.runs.openReviews(T)
      expect(open).toHaveLength(1)
      await b.services.runs.answerReview(T, open[0].id, { decision: 'approved', by: 'dana', changes: { lines: open[0].data.lines.filter((l: any) => l.found) } })
      await b.worker.drain()
      const run = (await b.services.runs.get(T, runId))!
      expect(run.run.status).toBe('finished')
      // the boxes before the review were not run again: no model call, no new read
      expect(b.fake.calls.length).toBe(0)
      expect(run.nodes.filter((n) => n.nodeId === 'read')).toHaveLength(1)
      // the person's edit went into the order that was created
      expect(erpApi.orders).toHaveLength(1)
      expect(erpApi.orders[0].body.lines).toHaveLength(1)
      expect(run.events.filter((e) => e.type === 'review.answered')).toHaveLength(1)
      expect(run.events.map((e) => e.type)).toEqual(expect.arrayContaining(['run.waiting', 'run.resumed', 'run.finished']))
      await b.close()
      toClose.pop()
    } finally {
      // a failed assertion must not leave a database folder open, and a scanner holding a file must not fail the test
      await Promise.all(toClose.map((p) => p.close().catch(() => {})))
      await database?.close().catch(() => {})
      await removeDir(dir)
    }
  })
})

describe('phase 0 proof 5: replay with one prompt changed makes no outside calls', () => {
  it('serves tools and connections from the record, calls only the changed box, never writes', async () => {
    const p = await createPlatform()
    const seed = await seedOrderIntake(p, T)
    const erpQueries = { n: 0 }
    p.registerDatabase('erp-main', counting(seed.erp, erpQueries))
    const mb = new FakeMailbox()
    mb.deliver(loadEmails()[0])
    const [{ runId }] = await p.services.ingress.pollMailbox(T, 'orders-mailbox', mb)
    await p.worker.drain()
    const original = (await p.services.runs.get(T, runId))!
    expect(original.run.status).toBe('finished')
    const origQty = original.nodes.find((n) => n.nodeId === 'read')!.output.lines[0].qty
    expect(origQty).toBe(200)

    const modelCalls = p.fake.calls.length
    const erpBefore = erpQueries.n
    const apiBefore = seed.erpApi.requests.length
    const text = (await p.services.prompts.versions(T, 'read-order.main'))[0].text

    const rep = await p.engine.replay({ tenantId: T, sourceRunId: runId, promptTexts: { 'read-order.main': text + '\nOn this customer sheets, quantities are in boxes of 10 pieces.' } })
    expect(rep.status).toBe('finished')
    const replayed = (await p.services.runs.get(T, rep.runId))!
    expect(replayed.run.mode).toBe('replay')
    expect(replayed.run.parentRunId).toBe(runId)
    // the changed box really changed its answer
    expect(replayed.nodes.find((n) => n.nodeId === 'read')!.output.lines[0].qty).toBe(2000)
    // exactly one model call: the box whose prompt changed. The route box was answered from the record.
    expect(p.fake.calls.length).toBe(modelCalls + 1)
    // no new queries on the ERP database, no new request to the ERP API, no new order
    expect(erpQueries.n).toBe(erpBefore)
    expect(seed.erpApi.requests.length).toBe(apiBefore)
    expect(seed.erpApi.orders).toHaveLength(1)
    // the replay itself is recorded, and says which calls were served from the record
    const flags = replayed.events.filter((e) => e.type.startsWith('call.')).map((e) => `${e.nodeId}:${e.data.replayed}${e.data.noop ? ':noop' : ''}`)
    expect(flags).toContain('kind:true')
    expect(flags).toContain('read:false')
    expect(flags).toContain('verify:true')
    expect(flags).toContain('create:false:noop')
    expect(replayed.nodes.find((n) => n.nodeId === 'create')!.output.dryRun).toBe(true)
    // the original run is untouched
    expect((await p.services.runs.get(T, runId))!.run.status).toBe('finished')
    await p.close()
  })

  it('refuses a call that is not in the recording: the run fails, nothing outside is touched', async () => {
    const quirky = (req: any) => {
      const out: any = orderIntakeModel(req)
      if (req.meta?.promptKey === 'read-order.main' && /USE PIPES/.test(req.prompt)) out.lines = [{ sku: 'PIPE-50', description: 'Steel pipe 50mm', qty: 1 }]
      return out
    }
    const p = await createPlatform({ fakeModel: quirky })
    const seed = await seedOrderIntake(p, T)
    const erpQueries = { n: 0 }
    p.registerDatabase('erp-main', counting(seed.erp, erpQueries))
    const mb = new FakeMailbox()
    mb.deliver(loadEmails()[0])
    const [{ runId }] = await p.services.ingress.pollMailbox(T, 'orders-mailbox', mb)
    await p.worker.drain()
    const before = erpQueries.n
    const text = (await p.services.prompts.versions(T, 'read-order.main'))[0].text
    const rep = await p.engine.replay({ tenantId: T, sourceRunId: runId, promptTexts: { 'read-order.main': text + ' USE PIPES' } })
    expect(rep.status).toBe('failed')
    const r = (await p.services.runs.get(T, rep.runId))!
    expect(r.run.error).toMatch(/not in the recording/)
    expect(erpQueries.n).toBe(before)
    expect(seed.erpApi.requests).toHaveLength(1)
    await p.close()
  })
})
