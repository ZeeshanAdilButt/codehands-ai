import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createPlatform, seedOrderIntake, loadEmails, type Platform } from '@ap/control-api'
import { FakeMailbox } from '@ap/adapters'
import { buildReplaySource, CallBroker, RunTracker } from '../packages/runtime/src/calls.ts'

/** A test case saved from a correct run reproduces that run, HTTP writes included. */

const T = 'demo-shop'
let p: Platform
let seed: Awaited<ReturnType<typeof seedOrderIntake>>
const byMsg: Record<string, string> = {}

beforeAll(async () => {
  p = await createPlatform()
  seed = await seedOrderIntake(p, T)
  const mailbox = new FakeMailbox()
  mailbox.deliver(...loadEmails())
  const got = await p.services.ingress.pollMailbox(T, 'orders-mailbox', mailbox)
  for (const g of got) byMsg[g.messageId] = g.runId
  await p.worker.drain()
})
afterAll(() => p.close())

describe('replaying an HTTP action', () => {
  it('scores 100% for unchanged deployments, one order or two', async () => {
    for (const msg of ['<m1001@northwind.example>', '<m1006@contoso.example>']) {
      await p.services.tests.createCaseFromRun(T, byMsg[msg]!, { name: msg })
    }
    const before = seed.erpApi.orders.length
    const bundle = (await p.services.deployments.labels(T, 'order-intake')).live!.bundleId
    const r = await p.services.tests.scoreBundle(T, 'order-intake', bundle)
    expect(r.results.map((x) => x.misses)).toEqual([[], []])
    expect(r.score).toBe(1)
    expect(seed.erpApi.orders.length).toBe(before)
  })

  it('uses each of two equal recordings once, in order, although their keys differ', async () => {
    const call = (key: string, output: number) => ({ type: 'call.http', nodeId: 'n', data: { kind: 'http', name: 'erp.POST', inputHash: `old-${key}`, input: { url: '/o', body: { a: 1 }, idempotencyKey: key }, output } })
    const source = buildReplaySource('run_old', [call('k1', 1), call('k2', 2)])
    const sink = { write: async () => {} } as any
    const ids = { tenantId: T, runId: 'run_new' }
    const broker = new CallBroker({ sink, ...ids, tracker: new RunTracker({} as any, sink, ids), replay: { source, allowLiveModel: false } })
    const ask = () => broker.call('n', 'http', 'erp.POST', { url: '/o', body: { a: 1 }, idempotencyKey: 'new' }, async () => ({ output: 0 }))
    expect([await ask(), await ask()]).toEqual([1, 2])
    await expect(ask()).rejects.toThrow(/not in the recording/)
  })
})
