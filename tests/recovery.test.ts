import { describe, expect, it, vi } from 'vitest'
import { DbCheckpointSaver } from '../packages/runtime/src/checkpointer.ts'
import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent } from '@ap/components'
import type { Platform } from '@ap/control-api'
import { RUN_QUEUE } from '@ap/services'
import { basicLib, deploy, miniPlatform, T } from './helpers.ts'

const ask = defineComponent({
  kind: 'review',
  name: 'reviews/ask',
  config: z.object({}),
  ports: ['approve', 'reject'],
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run({ input, ctx }) {
    const answer = await ctx.askHuman({ question: 'ok?', options: ['approve', 'reject'], data: input })
    return exit(answer.decision, input)
  },
})

const DOUBLE = `
workflow: plain
nodes:
  start: { use: triggers/manual }
  d: { use: code/double, in: { n: $.trigger.n } }
edges:
  - start -> d
`
const REVIEW = `
workflow: asks
nodes:
  start: { use: triggers/manual }
  r: { use: reviews/ask, in: { n: $.trigger.n } }
  d: { use: code/double, in: { n: $.trigger.n } }
edges:
  - start -> r
  - r.approve -> d
`

async function platform() {
  const p = await miniPlatform([...basicLib, ask])
  await deploy(p, DOUBLE)
  await deploy(p, REVIEW)
  return p
}
const age = (p: Platform, runId: string) => p.root.query(`update runs set created_at = now() - interval '1 hour' where id = $1`, [runId])
const status = async (p: Platform, runId: string) => (await p.services.runs.get(T, runId))!.run.status
const messages = (p: Platform, runId: string) => p.root.query<{ status: string; dedupe_key: string }>(`select status, dedupe_key from queue_messages where payload->>'runId' = $1 order by created_at`, [runId])
const create = async (p: Platform, workflow: string, test = false) => (await p.engine.createRun({ tenantId: T, workflow, input: { n: 2 }, triggerKind: 'api', test })).runId

/** A run paused at its review, and the review answered by hand: what a stop between the answer and the queue leaves. */
async function answeredButNotQueued(p: Platform) {
  const runId = await create(p, 'asks')
  await p.queue.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId }, dedupeKey: `start:${runId}` })
  await p.worker.drain()
  expect(await status(p, runId)).toBe('waiting')
  await p.root.query(`update reviews set status = 'answered', answer = '{"decision":"approve"}'::jsonb, answered_at = now() - interval '1 hour' where run_id = $1`, [runId])
  return runId
}

describe('runs lost between two writes are picked up again', () => {
  it('starts a run whose queue message was never written, live or test', async () => {
    const p = await platform()
    const live = await create(p, 'plain')
    const test = await create(p, 'plain', true)
    await age(p, live)
    await age(p, test)
    await p.services.recovery.sweep(T)
    await p.worker.drain()
    expect([await status(p, live), await status(p, test)]).toEqual(['finished', 'finished'])
  })

  it('leaves a fresh run and a run that has a message alone', async () => {
    const p = await platform()
    const fresh = await create(p, 'plain')
    const later = await create(p, 'plain')
    await age(p, later)
    await p.queue.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId: later }, runAt: new Date(Date.now() + 3_600_000) })
    await p.services.recovery.sweep(T)
    expect(await messages(p, fresh)).toHaveLength(0)
    expect(await messages(p, later)).toHaveLength(1)
  })

  it('resumes a run whose answer never reached the queue', async () => {
    const p = await platform()
    const runId = await answeredButNotQueued(p)
    await p.services.recovery.sweep(T)
    await p.worker.drain()
    expect(await status(p, runId)).toBe('finished')
  })

  /** What the review box got back from a person whose answer was stored, but never queued. */
  async function lostCorrection() {
    const got: unknown[] = []
    const fixes = defineComponent({
      kind: 'review', name: 'reviews/fixes', config: z.object({}), ports: ['approve'], input: z.object({ n: z.number() }), output: z.object({ n: z.number() }),
      async run({ input, ctx }) {
        const answer = await ctx.askHuman({ question: 'ok?', options: ['approve'], data: { email: 'old@acme.test' } })
        got.push(answer.changes)
        return exit('approve', input)
      },
    })
    const p = await miniPlatform([...basicLib, fixes])
    await deploy(p, REVIEW.replace('workflow: asks', 'workflow: fixes').replace('reviews/ask', 'reviews/fixes'))
    const runId = await create(p, 'fixes')
    await p.engine.process(T, runId)
    const [review] = await p.root.query<{ id: string }>('select id from reviews where run_id = $1', [runId])
    const enqueue = p.queue.enqueue.bind(p.queue)
    p.queue.enqueue = async () => { throw new Error('stopped here') }
    await expect(p.services.runs.answerReview(T, review.id, { decision: 'approve', changes: { email: 'new@acme.test' } })).rejects.toThrow('stopped here')
    p.queue.enqueue = enqueue
    const [row] = await p.root.query("update reviews set answered_at = now() - interval '1 hour' where id = $1 returning answer", [review.id])
    expect(JSON.stringify(row.answer)).toContain('[REDACTED_EMAIL]')
    return { p, runId, got, reviewId: review.id }
  }

  it('gives the box the real values of a lost answer, not the markers that are shown', async () => {
    const { p, runId, got } = await lostCorrection()
    await p.services.recovery.sweep(T)
    await p.worker.drain()
    expect(await status(p, runId)).toBe('finished')
    expect(got).toEqual([{ email: 'new@acme.test' }])
  })

  it('stops the run when the real values of a lost answer are gone', async () => {
    const { p, runId, got, reviewId } = await lostCorrection()
    await p.root.query('update reviews set pending_answer = null where id = $1', [reviewId])
    await p.services.recovery.sweep(T)
    await p.worker.drain()
    expect(await status(p, runId)).toBe('failed')
    expect(got).toEqual([])
  })

  it('gives the box an answer that came before its pause was saved', async () => {
    const got: unknown[] = []
    const take = defineComponent({
      kind: 'review',
      name: 'reviews/ask',
      config: z.object({}),
      ports: ['approve', 'reject'],
      input: z.object({ n: z.number() }),
      output: z.object({ n: z.number() }),
      async run({ input, ctx }) {
        const answer = await ctx.askHuman({ question: 'ok?', options: ['approve', 'reject'], data: input })
        got.push(answer.by)
        return exit(answer.decision, input)
      },
    })
    const p = await miniPlatform([...basicLib, take], { worker: { retryInMs: 60_000 } })
    await deploy(p, DOUBLE)
    await deploy(p, REVIEW)
    // the database fails once, as the pause is saved: the review is open and the start waits for its next attempt
    const put = DbCheckpointSaver.prototype.putWrites
    let failed = false
    const spy = vi.spyOn(DbCheckpointSaver.prototype, 'putWrites').mockImplementation(async function (this: DbCheckpointSaver, config, writes, taskId) {
      if (!failed && writes.some(([channel]) => channel === '__interrupt__')) {
        failed = true
        throw new Error('the database went away')
      }
      return put.call(this, config, writes, taskId)
    })
    const runId = await create(p, 'asks')
    await p.queue.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId }, dedupeKey: `start:${runId}` })
    await p.worker.tick()
    spy.mockRestore()
    const [review] = await p.root.query<{ id: string }>(`select id from reviews where run_id = $1 and status = 'asked'`, [runId])
    await p.services.runs.answerReview(T, review!.id, { decision: 'approve', by: 'a@b.test' })
    await p.worker.drain()
    expect([await status(p, runId), got]).toEqual(['finished', ['a@b.test']])
  })

  /** A run waiting at its review about an email address. */
  async function waitingOnAddress() {
    const mail = defineComponent({
      kind: 'review',
      name: 'reviews/ask',
      config: z.object({}),
      ports: ['approve', 'reject'],
      input: z.object({ n: z.number() }),
      output: z.object({ n: z.number() }),
      async run({ input, ctx }) {
        return exit((await ctx.askHuman({ question: 'ok?', options: ['approve', 'reject'], data: { text: 'write to kim@private.example' } })).decision, input)
      },
    })
    const p = await miniPlatform([...basicLib, mail])
    await deploy(p, DOUBLE)
    await deploy(p, REVIEW)
    const runId = await create(p, 'asks')
    await p.queue.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId }, dedupeKey: `start:${runId}` })
    await p.worker.drain()
    const [review] = await p.root.query<{ id: string }>(`select id from reviews where run_id = $1`, [runId])
    return { p, reviewId: review!.id }
  }

  it('shows the hidden values of a review only while it waits for an answer', async () => {
    const { p, reviewId } = await waitingOnAddress()
    expect((await p.services.runs.review(T, reviewId)).data).toEqual({ text: 'write to kim@private.example' })
    await p.services.runs.answerReview(T, reviewId, { decision: 'approve' })
    await p.worker.drain()
    expect((await p.services.runs.review(T, reviewId)).data).toEqual({ text: 'write to [REDACTED_EMAIL]' })
  })

  it('takes the same hidden correction sent twice, and refuses another one', async () => {
    const { p, reviewId } = await waitingOnAddress()
    const answer = (email: string) => p.services.runs.answerReview(T, reviewId, { decision: 'approve', changes: { email } })
    await answer('new@acme.test')
    await p.worker.drain()
    await expect(answer('new@acme.test')).resolves.toBeTruthy()
    await expect(answer('other@acme.test')).rejects.toThrow('already answered')
  })

  it('marks failed a run whose message used all its attempts', async () => {
    const p = await platform()
    const runId = await create(p, 'plain')
    await age(p, runId)
    await p.queue.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId } })
    await p.root.query(`update queue_messages set status = 'failed', attempts = max_attempts where payload->>'runId' = $1`, [runId])
    await p.services.recovery.sweep(T)
    expect(await status(p, runId)).toBe('failed')
  })

  it('gives up after three tries of its own, and does not start a run that is a week old', async () => {
    const p = await platform()
    const often = await create(p, 'plain')
    await age(p, often)
    for (let i = 1; i <= 3; i++) {
      await p.queue.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId: often }, dedupeKey: `sweep:${often}:${i}` })
    }
    await p.root.query(`update queue_messages set status = 'done' where payload->>'runId' = $1`, [often])
    const old = await create(p, 'plain')
    await p.root.query(`update runs set created_at = now() - interval '8 days' where id = $1`, [old])
    await p.services.recovery.sweep(T)
    expect([await status(p, often), await status(p, old)]).toEqual(['failed', 'failed'])
    expect(await messages(p, old)).toHaveLength(0)
  })

  it('leaves a replay alone that was only just created and has no event yet', async () => {
    const p = await platform()
    const runId = (await p.engine.createRun({ tenantId: T, workflow: 'plain', input: { n: 2 }, triggerKind: 'replay', mode: 'replay' })).runId
    await p.root.query('delete from events where run_id = $1', [runId])
    await p.services.recovery.sweep(T)
    expect(await status(p, runId)).toBe('queued')
  })

  it('closes a replay that no process is running any more', async () => {
    const p = await platform()
    const runId = (await p.engine.createRun({ tenantId: T, workflow: 'plain', input: { n: 2 }, triggerKind: 'replay', mode: 'replay' })).runId
    await p.services.recovery.sweep(T)
    expect(await status(p, runId)).toBe('queued')
    await p.root.query(`update events set ts = now() - interval '2 hours' where run_id = $1`, [runId])
    await age(p, runId)
    await p.services.recovery.sweep(T)
    expect(await status(p, runId)).toBe('failed')
  })
})
