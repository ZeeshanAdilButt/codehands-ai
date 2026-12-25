/** `parallel` on a for-each: several items at once, never more than asked, and only where that is safe. */
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineComponent, library } from '@ap/components'
import { exit } from '@ap/core'
import { repeatScore } from '../apps/console/src/repeat.ts'
import { deploy, double, manual, miniPlatform, runOnce, T } from './helpers.ts'

const forEach = library.find((c) => c.name === 'flow/for-each')!
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const list = (n: number) => Array.from({ length: n }, (_, i) => i)

let inFlight = 0
let most = 0
let ran: number[] = []
let during: (n: number) => Promise<void> | void = () => {}
const slow = defineComponent({
  kind: 'code',
  name: 'code/slow',
  config: z.object({}),
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run({ input }) {
    most = Math.max(most, ++inFlight)
    ran.push(input.n)
    try {
      // earlier items take longer, so they finish out of order
      await sleep(20 + (5 - (input.n % 5)) * 20)
      await during(input.n)
      return { n: input.n * 10 }
    } finally {
      inFlight--
    }
  },
})
const parity = defineComponent({
  kind: 'route',
  name: 'routes/parity',
  config: z.object({}),
  ports: ['even', 'odd'],
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run({ input }) {
    return exit(input.n % 2 ? 'odd' : 'even', { n: input.n })
  },
})
const asks = defineComponent({
  kind: 'code',
  name: 'code/asks',
  config: z.object({}),
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run({ input, ctx }) {
    await ctx.askHuman({ question: 'ok?' })
    return input
  },
})
const review = defineComponent({
  kind: 'review',
  name: 'reviews/ask',
  config: z.object({}),
  ports: ['approved', 'rejected'],
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run({ input }) {
    return exit('approved', input)
  },
})
const post = defineComponent({
  kind: 'action',
  name: 'actions/post',
  config: z.object({}),
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run({ input }) {
    return input
  },
})

const comps = [manual, double, forEach, slow, parity, asks, review, post]
const reset = () => {
  inFlight = 0
  most = 0
  ran = []
  during = () => {}
}
const loop = (config: string, body = '  work: { use: code/slow, in: { n: $.item } }', edges = '  - loop -> work') => `workflow: many
version: 1
nodes:
  start: { use: triggers/manual }
  loop: { use: flow/for-each, over: $.trigger.items, config: ${config} }
${body}
  after: { use: code/double, in: { n: $.nodes.loop.count } }
edges:
  - start -> loop
${edges}
  - loop.done -> after
`
const branches = [
  `  pick: { use: routes/parity, in: { n: $.item } }
  even: { use: code/slow, in: { n: $.nodes.pick.n } }
  odd: { use: code/double, in: { n: $.nodes.pick.n } }`,
  `  - loop -> pick
  - pick.even -> even
  - pick.odd -> odd`,
] as const

describe('a for-each with parallel', () => {
  it('runs several items at once, never more than asked, and keeps the results in the order of the list', async () => {
    reset()
    // the first ones wait for each other, so a slow computer cannot make them miss each other
    during = () => vi.waitUntil(() => most >= 3, { timeout: 5000 }).then(() => {})
    const p = await miniPlatform(comps)
    await deploy(p, loop('{ parallel: 3 }', ...branches))
    const r = await runOnce(p, 'many', { items: list(9) })
    expect(r.run.status).toBe('finished')
    expect(most).toBe(3)
    const out = (r.run.output as any).nodes
    expect(out.after.n).toBe(18)
    expect(out.loop.count).toBe(9)
    expect(out.loop.items.map((i: any) => i.index)).toEqual(list(9))
    expect(out.loop.items[4]).toEqual({ index: 4, nodes: { pick: { n: 4 }, even: { n: 40 }, odd: null }, ports: { pick: 'even', even: 'default', odd: null } })
    expect(out.loop.items[5].nodes).toEqual({ pick: { n: 5 }, even: null, odd: { n: 10 } })
    expect(r.events.filter((e) => e.type === 'node.finished' && e.nodeId === 'loop')).toHaveLength(1)
    await p.close()
  })

  it('two runs whose items happened to finish in another order still count as the same path', async () => {
    const node = (nodeId: string, visit: number, at: number) => ({ nodeId, visit, attempt: 1, status: 'ok', port: 'default', input: { n: visit }, output: { n: visit }, startedAt: new Date(at).toISOString() })
    const view = (id: string, nodes: ReturnType<typeof node>[]) => ({ run: { id, status: 'finished', output: {} }, nodes, reviews: [], events: [] })
    const one = view('a', [node('read', 1, 1), node('read', 2, 2), node('check', 1, 3), node('check', 2, 4)])
    const two = view('b', [node('read', 2, 1), node('read', 1, 2), node('check', 2, 3), node('read', 3, 3), node('check', 1, 4)].filter((n) => n.visit < 3))
    const score = repeatScore([one, two] as any)
    expect(score.path.same).toBe(2)
    expect(score.boxes.every((b) => b.variants === 1)).toBe(true)
  })

  it('without the setting still runs one at a time', async () => {
    reset()
    const p = await miniPlatform(comps)
    await deploy(p, loop('{}'))
    expect((await runOnce(p, 'many', { items: list(3) })).run.status).toBe('finished')
    expect(most).toBe(1)
    await p.close()
  })

  it('one item failing starts no more items, and the ones already running finish and are recorded', async () => {
    reset()
    const p = await miniPlatform(comps)
    await deploy(p, loop('{ parallel: 2 }', '  work: { use: code/slow, in: { n: $.item }, config: { tries: 1 } }'))
    during = (n) => {
      if (n === 1) throw new Error('item one is broken')
    }
    const r = await runOnce(p, 'many', { items: list(8) })
    expect(r.run.status).toBe('failed')
    expect(r.run.error).toMatch(/item one is broken/)
    expect(inFlight).toBe(0)
    expect(ran.length).toBeLessThan(5)
    const view = (await p.services.runs.get(T, r.run.id))!
    expect(view.nodes.filter((n) => n.status === 'running')).toHaveLength(0)
    await p.close()
  })

  it('a pass that is cut off carries on without running the finished items again', async () => {
    reset()
    const p = await miniPlatform(comps)
    await deploy(p, loop('{ parallel: 2 }'))
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'many', input: { items: list(6) }, triggerKind: 'api' })
    const lost = new AbortController()
    during = (n) => {
      if (n === 4) lost.abort(new Error('lost'))
    }
    await expect(p.engine.process(T, runId, undefined, { signal: lost.signal })).rejects.toThrow('lost')
    await vi.waitFor(() => expect(inFlight).toBe(0), { timeout: 5000 })
    const done = (await p.services.runs.get(T, runId))!.nodes.filter((n) => n.nodeId === 'work' && n.status === 'ok').map((n) => n.visit - 1)
    expect(done.length).toBeGreaterThanOrEqual(2)
    reset()
    expect((await p.engine.process(T, runId)).status).toBe('finished')
    expect(ran.filter((n) => done.includes(n))).toEqual([])
    const out = (await p.services.runs.get(T, runId))!.run.output as any
    expect(out.nodes.loop.items.map((i: any) => i.nodes.work.n)).toEqual([0, 10, 20, 30, 40, 50])
    await p.close()
  })

  it('is refused where running items at once is not safe, and allowed one at a time', async () => {
    const p = await miniPlatform(comps)
    const cases: [string, string, RegExp][] = [
      ['  ask: { use: reviews/ask, in: { n: $.item } }', '  - loop -> ask', /"ask".*cannot run items at once.*person/],
      ['  send: { use: actions/post, in: { n: $.item } }', '  - loop -> send', /"send".*cannot run items at once.*writes/],
      ['  work: { use: code/slow, in: { n: $.item }, config: { retry_for: 1h } }', '  - loop -> work', /"work".*cannot run items at once.*retry_for/],
      ['  a: { use: code/slow, in: { n: $.item } }\n  b: { use: routes/parity, in: { n: $.item } }', '  - loop -> a\n  - a -> b\n  - b.odd -> a', /cannot run items at once.*cycle/],
    ]
    for (const [body, edges, message] of cases) {
      await expect(deploy(p, loop('{ parallel: 2 }', body, edges))).rejects.toThrow(message)
      await deploy(p, loop('{ parallel: 1 }', body, edges))
    }
    await expect(deploy(p, loop('{ parallel: 50 }'))).rejects.toThrow(/parallel/)
    await p.close()
  })

  it('a box that asks a person after all fails the run instead of losing the other items', async () => {
    reset()
    const p = await miniPlatform(comps)
    await deploy(p, loop('{ parallel: 2 }', '  work: { use: code/asks, in: { n: $.item } }'))
    const r = await runOnce(p, 'many', { items: list(3) })
    expect(r.run.status).toBe('failed')
    expect(r.run.error).toMatch(/asks a person/)
    expect((await p.services.runs.get(T, r.run.id))!.reviews).toHaveLength(0)
    await p.close()
  })
})
