import { describe, expect, it } from 'vitest'
import type { Queue, RunProcessor } from '@ap/ports'
import { RUN_QUEUE, Worker } from '@ap/services'
import { basicLib, deploy, miniPlatform, T } from './helpers.ts'

const DOUBLE = `
workflow: plain
nodes:
  start: { use: triggers/manual }
  d: { use: code/double, in: { n: $.trigger.n } }
edges:
  - start -> d
`

describe('a run job that throws is tried again later, and later still', () => {
  it('waits 5 s, 30 s, 3 minutes, then 5 minutes', async () => {
    const waits: unknown[] = []
    let attempts = 0
    const queue = {
      claim: async () => ({ id: 'm', tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId: 'r' }, attempts: ++attempts }),
      fail: async (_id: string, _e: string, o: { retryInMs?: number }) => (waits.push(o.retryInMs), { final: false }),
    } as unknown as Queue
    const engine = { process: async () => Promise.reject(new Error('database gone')) } as unknown as RunProcessor
    const worker = new Worker(queue, engine)
    for (let i = 0; i < 4; i++) await worker.tick()
    expect(waits).toEqual([5_000, 30_000, 180_000, 300_000])
  })

  it('on the platform, a fault of a moment does not use up the run', async () => {
    const p = await miniPlatform(basicLib, { worker: {} })
    await deploy(p, DOUBLE)
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'plain', input: { n: 2 }, triggerKind: 'api' })
    await p.queue.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId } })
    const real = p.engine.process
    p.engine.process = async () => Promise.reject(new Error('database gone'))
    await p.worker.tick()
    p.engine.process = real
    const [m] = await p.root.query(`select status, max_attempts, extract(epoch from (run_at - now()))::float as ahead from queue_messages where payload->>'runId' = $1`, [runId])
    expect([m.status, m.max_attempts]).toEqual(['ready', 5])
    expect(m.ahead).toBeGreaterThan(4)
    await p.close()
  })
})
