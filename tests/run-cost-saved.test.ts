import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineComponent } from '@ap/core'
import type { ModelProvider } from '@ap/ports'
import { T, deploy, manual, miniPlatform } from './helpers.ts'

const pay = (name: string, model: string) =>
  defineComponent({
    kind: 'code',
    name,
    config: z.object({}),
    input: z.object({ n: z.number() }),
    output: z.object({ n: z.number() }),
    async run({ input, ctx }) {
      await (ctx as any).model.generate({ model, prompt: 'x' })
      return { n: input.n }
    },
  })

const WF = `
workflow: two-calls
nodes:
  start: { use: triggers/manual }
  one: { use: code/pay-one, in: { n: $.trigger.n }, tries: 1 }
  two: { use: code/pay-two, in: { n: $.nodes.one.n }, tries: 1 }
edges:
  - start -> one
  - one -> two
`

describe('what a run has spent is on the run while it goes on, not only when a pass ends', () => {
  it('shows the cost of the first box on the run while the second box is paid for', async () => {
    let seenWhilePaying: { cost: number; tokens: number; steps: number } | undefined
    let p: Awaited<ReturnType<typeof miniPlatform>>
    const provider = (prefix: string, onCall?: () => Promise<void>): ModelProvider => ({
      name: prefix,
      supports: (m) => m.startsWith(prefix),
      async generate(req) {
        await onCall?.()
        return { text: '{}', json: {}, model: req.model, provider: prefix, tokensIn: 10, tokensOut: 5, costUsd: 0.01, latencyMs: 1 } as any
      },
    })
    const peek = async () => {
      const r = (await p.root.forTenant(T).query('select cost_usd, tokens, steps from runs'))[0]
      seenWhilePaying = { cost: Number(r.cost_usd), tokens: Number(r.tokens), steps: Number(r.steps) }
    }
    p = await miniPlatform([manual, pay('code/pay-one', 'one-m'), pay('code/pay-two', 'two-m')], { extraProviders: [provider('one-m'), provider('two-m', peek)] })
    await deploy(p, WF)
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'two-calls', input: { n: 1 }, triggerKind: 'api' })
    await p.engine.process(T, runId)
    // a worker killed during the second box leaves exactly this behind
    expect(seenWhilePaying).toEqual({ cost: 0.01, tokens: 15, steps: expect.any(Number) })
    expect(seenWhilePaying!.steps).toBeGreaterThan(0)
    const done = (await p.root.forTenant(T).query('select cost_usd, tokens from runs where id = $1', [runId]))[0]
    expect(Number(done.cost_usd)).toBeCloseTo(0.02, 10)
    expect(Number(done.tokens)).toBe(30)
    await p.close()
  })

  it('does not write the totals of a pass that was told to stop: the pass that has the run does', async () => {
    const ctl = new AbortController()
    const provider = (prefix: string, after?: () => void): ModelProvider => ({
      name: prefix,
      supports: (m) => m.startsWith(prefix),
      async generate(req) {
        after?.()
        return { text: '{}', json: {}, model: req.model, provider: prefix, tokensIn: 10, tokensOut: 5, costUsd: 0.01, latencyMs: 1 } as any
      },
    })
    const p = await miniPlatform([manual, pay('code/pay-one', 'one-m'), pay('code/pay-two', 'two-m')], {
      extraProviders: [provider('one-m'), provider('two-m', () => ctl.abort(new Error('another worker has the run')))],
    })
    await deploy(p, WF)
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'two-calls', input: { n: 1 }, triggerKind: 'api' })
    await p.engine.process(T, runId, undefined, { signal: ctl.signal }).catch(() => {})
    const r = (await p.root.forTenant(T).query('select cost_usd from runs where id = $1', [runId]))[0]
    // the first box was saved while this pass had the run; the second came after it was told to stop
    expect(Number(r.cost_usd)).toBeCloseTo(0.01, 10)
    await p.close()
  })
})
