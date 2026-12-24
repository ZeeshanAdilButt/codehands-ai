import { afterEach, describe, expect, it } from 'vitest'
import { ComponentRegistry, parseWorkflowYaml } from '@ap/core'
import { analyzeWorkflow } from '@ap/runtime'
import type { Platform, PlatformOptions } from '@ap/control-api'
import person from '../packages/components/src/reviews/person.ts'
import { deploy, double, manual, miniPlatform, T } from './helpers.ts'

const HOUR = 3_600_000
const flow = (config: string, expired = true) => `workflow: w
nodes:
  start: { use: triggers/manual }
  desk: { use: reviews/person, in: { data: $.trigger }, config: { ${config} } }
  twice: { use: code/double, in: { n: $.trigger.n } }
${expired ? '  late: { use: code/double, in: { n: $.trigger.n } }\n' : ''}edges:
  - start -> desk
  - desk.approved -> twice
${expired ? '  - desk.expired -> late\n' : ''}`

let p: Platform
let now = 0
afterEach(async () => { await p?.close(); p = undefined as never })

async function setUp(config: string, o: PlatformOptions = {}) {
  now = Date.now()
  p = await miniPlatform([manual, double, person], { clock: { now: () => new Date(now) }, ...o })
  await deploy(p, flow(config, config.includes('due_in')))
}
async function start() {
  const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'w', input: { n: 2 }, triggerKind: 'api' })
  await p.engine.process(T, runId)
  return { runId, reviewId: (await p.services.runs.openReviews(T)).find((r) => r.runId === runId)!.id }
}
const view = async (id: string) => (await p.services.runs.get(T, id))!
const boxes = async (id: string) => (await view(id)).nodes.map((n) => n.nodeId)
const say = (reviewId: string, decision: string, who: string | undefined, extra = {}) => p.services.runs.answerReview(T, reviewId, { decision, by: who, ...extra }, { via: 'console', voter: who })
const tick = async (ms: number) => {
  now += ms
  const r = await p.services.waits.expire(T)
  await p.worker.drain()
  return r.ended
}

describe('a review with a deadline', () => {
  it('is answered on time, and the old deadline does nothing afterwards', async () => {
    await setUp('due_in: 4h')
    const { runId, reviewId } = await start()
    expect(await tick(3 * HOUR)).toBe(0)
    await say(reviewId, 'approved', 'lina@shop.example')
    await p.worker.drain()
    expect(await tick(2 * HOUR)).toBe(0)
    expect(await boxes(runId)).toEqual(['start', 'desk', 'twice'])
  })

  it('leaves through expired when nobody answers, and a later answer is refused', async () => {
    await setUp('due_in: 4h')
    const { runId, reviewId } = await start()
    expect(await tick(4 * HOUR + 1000)).toBe(1)
    const v = await view(runId)
    expect(v.run.status).toBe('finished')
    expect(v.nodes.map((n) => n.nodeId)).toEqual(['start', 'desk', 'late'])
    expect(v.reviews[0]!.status).toBe('expired')
    await expect(say(reviewId, 'approved', 'lina@shop.example')).rejects.toThrow('nobody answered this review in time')

    const replay = await p.engine.replay({ tenantId: T, sourceRunId: runId })
    expect((await view(replay.runId)).nodes.map((n) => n.nodeId)).toEqual(['start', 'desk', 'late'])
  })

  it('has one end when an answer and the deadline come together', async () => {
    await setUp('due_in: 4h')
    const { runId, reviewId } = await start()
    now += 4 * HOUR + 1000
    const [answer] = await Promise.allSettled([say(reviewId, 'approved', 'lina@shop.example'), p.services.waits.expire(T), p.services.waits.expire(T)])
    await p.worker.drain()
    const v = await view(runId)
    expect(v.run.status).toBe('finished')
    expect(v.nodes.map((n) => n.nodeId)).toEqual(['start', 'desk', answer.status === 'fulfilled' ? 'twice' : 'late'])
  })

  it('reminds once at half of the time, then asks once more with somebody else named', async () => {
    await setUp('due_in: 4h, remind: true, escalate_to: "the shop manager"')
    const { runId, reviewId } = await start()
    const row = async () => (await p.root.forTenant(T).query('select reminded_at, escalated_at, due_at, status from reviews where id = $1', [reviewId]))[0]!
    await tick(HOUR)
    expect((await row()).reminded_at).toBeNull()
    await tick(HOUR + 1000)
    const reminded = (await row()).reminded_at
    expect(reminded).not.toBeNull()
    expect(await tick(2 * HOUR)).toBe(0)
    expect(await row()).toMatchObject({ status: 'asked', reminded_at: reminded })
    expect((await p.services.runs.openReviews(T))[0]).toMatchObject({ alsoWith: 'the shop manager' })
    // the same time again, and the person who was asked first still counts
    expect(await tick(3 * HOUR)).toBe(0)
    await say(reviewId, 'approved', 'lina@shop.example')
    await p.worker.drain()
    expect(await boxes(runId)).toEqual(['start', 'desk', 'twice'])
  })

  it('ends when the second time is up as well', async () => {
    await setUp('due_in: 4h, escalate_to: "the shop manager"')
    const { runId } = await start()
    expect(await tick(4 * HOUR + 1000)).toBe(0)
    expect(await tick(4 * HOUR + 1000)).toBe(1)
    expect(await boxes(runId)).toEqual(['start', 'desk', 'late'])
  })

  it('goes on after a stop between the end of the time and the message that wakes the run', async () => {
    await setUp('due_in: 4h')
    const { runId, reviewId } = await start()
    await p.root.forTenant(T).transaction(async (tx) => {
      await tx.query(`update reviews set status = 'expired' where id = $1`, [reviewId])
      await tx.query(`update run_waits set state = 'expired', ended_at = now() - interval '1 hour' where id = $1`, [reviewId])
    })
    await p.services.recovery.sweep(T)
    await p.worker.drain()
    expect(await boxes(runId)).toEqual(['start', 'desk', 'late'])
  })

  it('cannot be deployed without a way on when nobody answers', () => {
    const lib = () => { const r = new ComponentRegistry(); for (const c of [manual, double, person]) r.register(c); return r }
    const check = (config: string, expired: boolean) => analyzeWorkflow(parseWorkflowYaml(flow(config, expired)), lib()).errors.join('\n')
    expect(check('due_in: 4h', true)).toBe('')
    expect(check('due_in: 4h', false)).toContain('its exit "expired" has to lead somewhere')
    expect(check('remind: true', false)).toContain('"remind" needs "due_in"')
    expect(check('escalate_to: Sam', false)).toContain('"escalate_to" needs "due_in"')
    expect(check('due_in: 5x', true)).toContain('duration')
  })
})

describe('a review that two people have to approve', () => {
  it('goes on after two different people said yes, not after one said it twice', async () => {
    await setUp('need: 2')
    const { runId, reviewId } = await start()
    expect(await say(reviewId, 'approved', 'Lina@shop.example')).toEqual({ runId, left: 1 })
    expect(await say(reviewId, 'approved', 'lina@shop.example')).toEqual({ runId, left: 1 })
    await p.worker.drain()
    expect((await view(runId)).run.status).toBe('waiting')
    expect((await p.services.runs.openReviews(T))[0]).toMatchObject({ need: 2, votes: [{ by: 'lina@shop.example', decision: 'approved' }] })
    expect(await say(reviewId, 'approved', 'omar@shop.example')).toEqual({ runId })
    await p.worker.drain()
    const v = await view(runId)
    expect(v.run.status).toBe('finished')
    expect(v.reviews[0]!.answeredBy).toBe('lina@shop.example, omar@shop.example')
  })

  it('counts two answers given at the same moment', async () => {
    await setUp('need: 2')
    const { runId, reviewId } = await start()
    const r = await Promise.all([say(reviewId, 'approved', 'lina@shop.example'), say(reviewId, 'approved', 'omar@shop.example')])
    expect(r.filter((x) => x.left === 1)).toHaveLength(1)
    await p.worker.drain()
    expect(await boxes(runId)).toEqual(['start', 'desk', 'twice'])
  })

  it('ends with one no', async () => {
    await setUp('need: 2')
    const { runId, reviewId } = await start()
    await say(reviewId, 'approved', 'lina@shop.example')
    await expect(say(reviewId, 'rejected', 'lina@shop.example')).rejects.toThrow('you already answered')
    expect(await say(reviewId, 'rejected', 'omar@shop.example', { comment: 'too much' })).toEqual({ runId })
    await p.worker.drain()
    expect((await view(runId)).reviews[0]).toMatchObject({ answeredBy: 'omar@shop.example', answer: { decision: 'rejected', comment: 'too much' } })
  })

  it('takes no vote without an account, and no change to the data', async () => {
    await setUp('need: 2')
    const { reviewId } = await start()
    await expect(p.services.runs.answerReview(T, reviewId, { decision: 'approved', by: 'api' }, { via: 'console' })).rejects.toThrow('This answer has no account')
    await expect(p.services.runs.answerReview(T, reviewId, { decision: 'approved', by: 'mcp' }, { via: 'mcp' })).rejects.toThrow('This answer has no account')
    await expect(say(reviewId, 'approved', 'lina@shop.example', { changes: { n: 3 } })).rejects.toThrow('cannot be changed')
    expect((await p.services.runs.openReviews(T))[0]!.votes).toEqual([])
  })

  it('needs both before the time is up', async () => {
    await setUp('need: 2, due_in: 4h')
    const { runId, reviewId } = await start()
    await say(reviewId, 'approved', 'lina@shop.example')
    await tick(4 * HOUR + 1000)
    await expect(say(reviewId, 'approved', 'omar@shop.example')).rejects.toThrow('in time')
    expect(await boxes(runId)).toEqual(['start', 'desk', 'late'])
  })
})
