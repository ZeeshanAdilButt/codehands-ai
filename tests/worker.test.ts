import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineComponent } from '@ap/components'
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

/** Holds every box that uses it until the test lets go. */
function gate() {
  let open!: () => void
  const held = new Promise<void>((r) => (open = r))
  let inside = 0
  const box = defineComponent({
    kind: 'code', name: 'code/gate', config: z.object({}), input: z.object({ n: z.number() }), output: z.object({ n: z.number() }),
    async run({ input }) {
      inside++
      await held
      return input
    },
  })
  return { box, open, inside: () => inside }
}
const HELD = `
workflow: held
nodes:
  start: { use: triggers/manual }
  g: { use: code/gate, in: { n: $.trigger.n } }
edges:
  - start -> g
`
const until = async (what: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 2000 && !(await what()); i++) await new Promise((r) => setTimeout(r, 10))
}

describe('one worker does several jobs, and no workspace keeps the others waiting', () => {
  it('a workspace with one message is served before the backlog of another', async () => {
    const p = await miniPlatform(basicLib)
    for (let i = 0; i < 20; i++) await p.queue.enqueue({ tenantId: 't1', queue: 'fair', payload: { runId: `a${i}` } })
    await p.queue.enqueue({ tenantId: 't2', queue: 'fair', payload: { runId: 'b' } })
    const served: string[] = []
    for (let i = 0; i < 3; i++) {
      const m = (await p.queue.claim('fair'))!
      served.push(m.tenantId)
      await p.queue.complete(m.id, m.attempts)
    }
    expect(served.slice(0, 2)).toContain('t2')
    await p.close()
  })

  it('a workspace at its limit is passed over', async () => {
    const p = await miniPlatform(basicLib, { env: { AP_WORKER_MAX_PER_WORKSPACE: '1' } })
    for (const [tenantId, runId] of [['t1', 'a'], ['t1', 'b'], ['t2', 'c']]) await p.queue.enqueue({ tenantId, queue: 'limit', payload: { runId } })
    expect([(await p.queue.claim('limit'))!.tenantId, (await p.queue.claim('limit'))!.tenantId].sort()).toEqual(['t1', 't2'])
    expect(await p.queue.claim('limit')).toBeUndefined()
    await p.close()
  })

  it('loop with a concurrency of 3 works on three runs at once, and stop waits for all of them', async () => {
    const g = gate()
    const p = await miniPlatform([...basicLib, g.box])
    await deploy(p, HELD)
    const ids: string[] = []
    for (let i = 0; i < 3; i++) {
      const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'held', input: { n: i }, triggerKind: 'api' })
      ids.push(runId)
      await p.queue.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId } })
    }
    const loop = p.worker.loop(10, 3)
    await until(() => g.inside() === 3)
    expect(g.inside()).toBe(3)
    const stopped = loop.stop()
    g.open()
    await stopped
    for (const id of ids) expect((await p.services.runs.get(T, id))!.run.status).toBe('finished')
    await p.close()
  })
})

describe('a stop does not spend a run\'s attempts', () => {
  it('hands the run back after the drain time, and another worker finishes it', async () => {
    const g = gate()
    const p = await miniPlatform([...basicLib, g.box])
    await deploy(p, HELD)
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'held', input: { n: 1 }, triggerKind: 'api' })
    await p.queue.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId } })
    const loop = new Worker(p.queue, p.engine, { drainMs: 50 }).loop(10)
    await until(() => g.inside() === 1)
    await loop.stop()
    const [m] = await p.root.query(`select status, attempts from queue_messages where payload->>'runId' = $1`, [runId])
    expect([m.status, m.attempts]).toEqual(['ready', 0])
    expect((await p.services.runs.get(T, runId))!.events.map((e) => e.type)).not.toContain('node.failed')
    g.open()
    await p.worker.drain()
    expect((await p.services.runs.get(T, runId))!.run.status).toBe('finished')
    await p.close()
  })
})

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
