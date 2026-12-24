/** Only the saved state a run can still go on from is kept: the last two steps while it lives, nothing once it is over. */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineComponent, library } from '@ap/components'
import { exit } from '@ap/core'
import type { Platform } from '@ap/control-api'
import { deploy, double, manual, miniPlatform, T } from './helpers.ts'

const forEach = library.find((c) => c.name === 'flow/for-each')!
const ask = defineComponent({
  kind: 'review',
  name: 'reviews/ask',
  config: z.object({}),
  ports: ['approve', 'reject'],
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run({ input, ctx }) {
    const a = await ctx.askHuman({ question: 'ok?', options: ['approve', 'reject'] })
    return exit(a.decision, input)
  },
})
const boom = defineComponent({
  kind: 'code', name: 'code/boom', config: z.object({ tries: z.number().default(1) }), input: z.object({ n: z.number() }), output: z.object({ n: z.number() }),
  async run() {
    throw new Error('broken')
  },
})

const flow = (name: string, last: string) => `
workflow: ${name}
nodes:
  start: { use: triggers/manual }
  lp: { use: flow/for-each, over: $.trigger.items }
  d: { use: code/double, in: { n: $.item } }
  r: { use: ${last}, in: { n: $.trigger.n } }
edges:
  - start -> lp
  - lp -> d
  - lp.done -> r
`
const INSIDE = `
workflow: inside
nodes:
  start: { use: triggers/manual }
  lp: { use: flow/for-each, over: $.trigger.items }
  r: { use: reviews/ask, in: { n: $.item } }
edges:
  - start -> lp
  - lp -> r
`

async function platform() {
  const p = await miniPlatform([manual, double, forEach, ask, boom])
  await deploy(p, flow('paused', 'reviews/ask'))
  await deploy(p, flow('broken', 'code/boom'))
  await deploy(p, INSIDE)
  return p
}
const start = async (p: Platform, workflow: string, n: number) => {
  const { runId } = await p.engine.createRun({ tenantId: T, workflow, input: { n: 1, items: Array.from({ length: n }, (_, i) => i) }, triggerKind: 'api' })
  const r = await p.engine.process(T, runId)
  return { runId, status: r.status }
}
const saved = async (p: Platform, runId: string) => {
  const [r] = await p.root.query(`select (select count(*)::int from checkpoints where thread_id = $1) as steps, (select count(*)::int from checkpoint_writes where thread_id = $1) as writes`, [runId])
  return r as { steps: number; writes: number }
}
const answer = async (p: Platform, runId: string) => {
  const [r] = await p.root.query(`select id from reviews where run_id = $1 and status = 'asked'`, [runId])
  await p.services.runs.answerReview(T, r.id, { decision: 'approve' })
  await p.engine.process(T, runId, { decision: 'approve' }, { reviewId: r.id })
}
const status = async (p: Platform, runId: string) => (await p.services.runs.get(T, runId))!.run.status

describe('saved run state does not grow with the run', () => {
  it('keeps at most two steps at a pause, and nothing after the end', async () => {
    const p = await platform()
    const run = await start(p, 'paused', 50)
    expect(run.status).toBe('waiting')
    expect((await saved(p, run.runId)).steps).toBeLessThanOrEqual(2)
    await answer(p, run.runId)
    expect(await status(p, run.runId)).toBe('finished')
    expect(await saved(p, run.runId)).toEqual({ steps: 0, writes: 0 })
    await p.close()
  })

  it('goes on from a review inside a for-each, item by item', async () => {
    const p = await platform()
    const run = await start(p, 'inside', 3)
    for (let i = 0; i < 3; i++) {
      expect((await saved(p, run.runId)).steps).toBeLessThanOrEqual(2)
      await answer(p, run.runId)
    }
    expect(await status(p, run.runId)).toBe('finished')
    expect((await p.services.runs.get(T, run.runId))!.reviews).toHaveLength(3)
    await p.close()
  })

  it('keeps nothing of a run that failed or was cancelled', async () => {
    const p = await platform()
    const failed = await start(p, 'broken', 2)
    expect(failed.status).toBe('failed')
    expect(await saved(p, failed.runId)).toEqual({ steps: 0, writes: 0 })
    const cancelled = await start(p, 'paused', 2)
    await p.services.runs.cancel(T, cancelled.runId)
    expect(await saved(p, cancelled.runId)).toEqual({ steps: 0, writes: 0 })
    await p.close()
  })
})
