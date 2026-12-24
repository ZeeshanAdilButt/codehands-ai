/**
 * What can go wrong with a run when messages come twice, a worker is taken for dead or a list is long. These need
 * no second connection, so they run on the embedded database (the races are in postgres-races.test.ts).
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineComponent, library } from '@ap/components'
import { exit } from '@ap/core'
import { executionKey, openState, sealState } from '@ap/ports'
import { RunEngine } from '@ap/runtime'
import { PgQueue } from '@ap/adapters'
import { RUN_QUEUE, Worker, type RunJob } from '@ap/services'
import { deploy, double, manual, miniPlatform, runOnce, T } from './helpers.ts'

const forEach = library.find((c) => c.name === 'flow/for-each')!

const ask = defineComponent({
  kind: 'review',
  name: 'reviews/ask',
  config: z.object({}),
  ports: ['approved', 'rejected'],
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run({ input, ctx }) {
    const a = await ctx.askHuman({ question: 'ok?', options: ['approved', 'rejected'] })
    return exit(a.decision, { n: input.n })
  },
})

const twoReviews = `workflow: two-reviews
version: 1
nodes:
  start: { use: triggers/manual }
  first: { use: reviews/ask, in: { n: $.trigger.n } }
  second: { use: reviews/ask, in: { n: $.nodes.first.n } }
  end: { use: code/double, in: { n: $.nodes.second.n } }
edges:
  - start -> first
  - first.approved -> second
  - second.approved -> end
`

const one = `workflow: one
version: 1
nodes:
  start: { use: triggers/manual }
  a: { use: code/double, in: { n: $.trigger.n } }
edges:
  - start -> a
`

describe('messages that come twice', () => {
  it('a resume delivered again never answers the next review', async () => {
    const p = await miniPlatform([manual, double, ask])
    await deploy(p, twoReviews)
    const { runId } = await p.services.ingress.api(T, 'two-reviews', { n: 1 })
    await p.worker.drain()
    const [first] = await p.services.runs.openReviews(T)
    await p.services.runs.answerReview(T, first.id, { decision: 'approved', by: 'ann' })
    // the worker handles the answer, then dies before it can say the message is done
    const msg = (await p.queue.claim(RUN_QUEUE))!
    const job = msg.payload as Extract<RunJob, { type: 'resume' }>
    expect((await p.engine.process(T, runId, job.answer, { reviewId: job.reviewId })).status).toBe('waiting')
    await p.root.query(`update queue_messages set locked_at = now() - interval '1 hour' where id = $1`, [msg.id])
    await p.worker.drain()

    const view = (await p.services.runs.get(T, runId))!
    expect(view.run.status).toBe('waiting')
    expect(view.reviews.map((r) => [r.nodeId, r.status])).toEqual([['first', 'answered'], ['second', 'asked']])
    await p.close()
  })

  it('a later answer that says something else is told it lost; repeating the winning one is fine', async () => {
    const p = await miniPlatform([manual, double, ask])
    await deploy(p, twoReviews)
    await p.services.ingress.api(T, 'two-reviews', { n: 1 })
    await p.worker.drain()
    const [first] = await p.services.runs.openReviews(T)
    const answer = (decision: string, changes?: Record<string, unknown>) => p.services.runs.answerReview(T, first.id, { decision, changes, by: 'bob' })
    await answer('approved', { n: 5 })
    await expect(answer('rejected')).rejects.toThrow(/already answered by bob: approved/)
    await expect(answer('approved', { n: 6 })).rejects.toThrow(/already answered/)
    await answer('approved')
    await answer('approved', { n: 5 })
    await p.close()
  })

  it('a second delivery queues the run when the first one died before it could', async () => {
    const p = await miniPlatform([manual, double])
    await deploy(p, one)
    await p.services.ingress.defineSource(T, { name: 'hook', kind: 'webhook', workflow: 'one' })
    // the first delivery: the run row is there, the message is not
    const died = await p.engine.createRun({ tenantId: T, workflow: 'one', input: { n: 2 }, triggerKind: 'webhook', dedupeKey: 'webhook:hook:evt-1' })
    const again = await p.services.ingress.webhook(T, 'hook', { n: 2 }, { 'idempotency-key': 'evt-1' })
    expect(again).toEqual({ runId: died.runId, deduped: true })
    await p.worker.drain()
    expect((await p.services.runs.get(T, died.runId))!.run.status).toBe('finished')
    await p.close()
  })

  it('a run cancelled while a worker is taking it stays cancelled', async () => {
    const p = await miniPlatform([manual, double])
    await deploy(p, one)
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'one', input: { n: 1 }, triggerKind: 'api' })
    // the cancel lands right after the engine has read the run
    let cancelled = false
    const root = {
      ...p.root,
      forTenant: (t: string) => {
        const db = p.root.forTenant(t)
        return {
          ...db,
          query: async (sql: string, params?: unknown[]) => {
            const rows = await db.query(sql, params)
            if (!cancelled && sql.startsWith('select * from runs')) {
              cancelled = true
              await p.services.runs.cancel(T, runId)
            }
            return rows as any
          },
        }
      },
    }
    const engine = new RunEngine({ ...p.engineDeps, root })
    expect((await engine.process(T, runId)).status).toBe('cancelled')
    const view = (await p.services.runs.get(T, runId))!
    expect(view.run.status).toBe('cancelled')
    expect(view.nodes).toHaveLength(0)
    await p.close()
  })
})

describe('a worker that was taken for dead', () => {
  it('cannot finish or fail the message another worker now holds', async () => {
    const p = await miniPlatform([manual, double])
    const q = new PgQueue(p.root, { staleAfterMs: 1000 })
    await q.enqueue({ tenantId: T, queue: 'lost', payload: { type: 'start', runId: 'run_x' } })
    const old = (await q.claim('lost'))!
    await p.root.query(`update queue_messages set locked_at = now() - interval '1 hour' where id = $1`, [old.id])
    const next = (await q.claim('lost'))!
    expect(next.id).toBe(old.id)
    expect(await q.touch(old.id, old.attempts)).toBe(false)
    await q.complete(old.id, old.attempts)
    expect((await q.fail(old.id, 'late', { attempts: old.attempts })).final).toBe(false)
    expect((await q.stats('lost')).active).toBe(1)
    expect(await q.touch(next.id, next.attempts)).toBe(true)
    await p.close()
  })

  it('stops its pass and writes nothing more about the run', async () => {
    let worker2: (() => Promise<void>) | undefined
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    const hold = defineComponent({
      kind: 'code',
      name: 'code/hold',
      config: z.object({}),
      input: z.object({ n: z.number() }),
      output: z.object({ n: z.number() }),
      async run({ input }) {
        await worker2?.()
        await held
        return input
      },
    })
    const p = await miniPlatform([manual, hold])
    await deploy(p, `workflow: held\nversion: 1\nnodes:\n  start: { use: triggers/manual }\n  a: { use: code/hold, in: { n: $.trigger.n } }\nedges:\n  - start -> a\n`)
    const { runId } = await p.services.ingress.api(T, 'held', { n: 1 })
    // while the box runs, the message is taken back and claimed by someone else
    worker2 = async () => {
      worker2 = undefined
      await p.root.query(`update queue_messages set attempts = attempts + 1 where queue = $1`, [RUN_QUEUE])
      setTimeout(release, 300)
    }
    await new Worker(p.queue, p.engine, { heartbeatMs: 30, retryInMs: 0 }).tick()
    const view = (await p.services.runs.get(T, runId))!
    expect(view.run.status).toBe('running')
    expect(view.events.map((e) => e.type)).not.toContain('node.failed')
    expect(view.events.filter((e) => e.type === 'node.finished' && e.nodeId === 'a')).toHaveLength(0)
    expect(view.events.map((e) => e.type)).not.toContain('run.finished')
    await p.close()
  })
})

describe('long lists and cycles inside a for-each', () => {
  it('a for-each over more items than LangGraph allows steps by default finishes', async () => {
    const p = await miniPlatform([manual, double, forEach])
    await deploy(p, `workflow: many\nversion: 1\nnodes:\n  start: { use: triggers/manual }\n  loop: { use: flow/for-each, over: $.trigger.items }\n  a: { use: code/double, in: { n: $.item } }\nedges:\n  - start -> loop\n  - loop -> a\n`)
    const r = await runOnce(p, 'many', { items: Array.from({ length: 40 }, (_, i) => i) })
    expect(r.run.status).toBe('finished')
    expect((r.run.output as any).nodes.loop.count).toBe(40)
    await p.close()
  })

  const again = defineComponent({
    kind: 'route',
    name: 'routes/again',
    config: z.object({ times: z.number().default(1000) }),
    ports: ['again', 'stop'],
    input: z.object({ n: z.number() }),
    output: z.object({ n: z.number() }),
    async run({ input, config }) {
      seen[input.n] = (seen[input.n] ?? 0) + 1
      return exit(seen[input.n] < config.times ? 'again' : 'stop', input)
    },
  })
  let seen: Record<number, number> = {}
  const cycle = (times: number) => `workflow: cycle-${times}
version: 1
nodes:
  start: { use: triggers/manual }
  loop: { use: flow/for-each, over: $.trigger.items }
  a: { use: code/double, in: { n: $.item } }
  back: { use: routes/again, in: { n: $.item }, config: { times: ${times} } }
edges:
  - start -> loop
  - loop -> a
  - a -> back
  - back.again -> a
`

  it('a run that was already waiting inside a long for-each when the limit arrived still carries on', async () => {
    const testKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    const key = executionKey(testKey)
    const p = await miniPlatform([manual, double, forEach, ask], { env: { AP_EXECUTION_KEY: testKey } })
    await deploy(p, `workflow: asked\nversion: 1\nnodes:\n  start: { use: triggers/manual }\n  loop: { use: flow/for-each, over: $.trigger.items }\n  one: { use: reviews/ask, in: { n: $.item } }\n  after: { use: code/double, in: { n: $.index } }\nedges:\n  - start -> loop\n  - loop -> one\n  - one.approved -> after\n`)
    const { runId } = await p.services.ingress.api(T, 'asked', { items: Array.from({ length: 12 }, (_, i) => i) })
    const approve = async () => {
      await p.worker.drain()
      const [r] = await p.services.runs.openReviews(T)
      await p.services.runs.answerReview(T, r.id, { decision: 'approved', by: 'ann' })
    }
    for (let i = 0; i < 10; i++) await approve()
    await p.worker.drain()
    // make the saved state look like the one the older code wrote: it did not note where each item started
    const rows = await p.root.query('select checkpoint_id, ns, checkpoint from checkpoints where thread_id = $1', [runId])
    let stripped = 0
    for (const r of rows) {
      const raw = openState([T, runId, r.ns, r.checkpoint_id, 'cp'], r.checkpoint, key)
      const saved = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'))
      for (const st of Object.values<any>(saved.channel_values?.each ?? {})) if (st?.base) (delete st.base, stripped++)
      const updated = sealState([T, runId, r.ns, r.checkpoint_id, 'cp'], Buffer.from(JSON.stringify(saved)).toString('base64'), key)
      await p.root.query('update checkpoints set checkpoint = $1 where thread_id = $2 and ns = $3 and checkpoint_id = $4', [updated, runId, r.ns, r.checkpoint_id])
    }
    expect(stripped).toBeGreaterThan(0)
    await approve()
    await approve()
    await p.worker.drain()
    const view = (await p.services.runs.get(T, runId))!
    expect(view.run.error ?? null).toBeNull()
    expect(view.run.status).toBe('finished')
    await p.close()
  })

  it('a cycle that never ends inside a for-each is stopped by the visit limit', async () => {
    seen = {}
    const p = await miniPlatform([manual, double, forEach, again])
    await deploy(p, cycle(1000))
    const r = await runOnce(p, 'cycle-1000', { items: [1, 2] })
    expect(r.run.status).toBe('failed')
    expect(r.run.error).toMatch(/over its limit of 10/)
    await p.close()
  })

  it('the visit limit inside a for-each is per item, not over the whole list', async () => {
    seen = {}
    const p = await miniPlatform([manual, double, forEach, again])
    await deploy(p, cycle(4))
    const r = await runOnce(p, 'cycle-4', { items: [1, 2, 3, 4, 5] })
    expect(r.run.status).toBe('finished')
    await p.close()
  })
})
