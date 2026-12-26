import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineComponent } from '@ap/core'
import type { ModelProvider } from '@ap/ports'
import { ModelGateway } from '@ap/adapters'
import { paidOf } from '@ap/core'
import { T, deploy, manual, miniPlatform } from './helpers.ts'

/** A provider that charges one cent a call and says what it answered. */
const voter = (prefix: string, answer: string): ModelProvider => ({
  name: prefix,
  supports: (m) => m.startsWith(prefix),
  async generate(req) {
    return { text: JSON.stringify({ answer }), json: { answer }, model: req.model, provider: prefix, tokensIn: 10, tokensOut: 5, costUsd: 0.01, latencyMs: 1 } as any
  },
})
const judge = (prefix: string, fail: boolean): ModelProvider => ({
  name: prefix,
  supports: (m) => m.startsWith(prefix),
  async generate(req) {
    if (fail) throw new Error('the judge is down')
    return { text: '{"winner":0}', json: { winner: 0 }, model: req.model, provider: prefix, tokensIn: 10, tokensOut: 5, costUsd: 0.01, latencyMs: 1 } as any
  },
})

describe('a consensus that fails after its models were paid', () => {
  it('says what was spent on the error, for a vote that did not agree and for a judge that failed', async () => {
    const gw = new ModelGateway([voter('va', 'A'), voter('vb', 'B'), judge('vj', true)])
    const unanimous = await gw.generate({ model: 'va', prompt: 'x', policy: { strategy: 'consensus', models: ['va', 'vb'], mode: 'unanimous' } }).catch((e) => e)
    expect(unanimous.message).toMatch(/unanimous/)
    expect(paidOf(unanimous)).toEqual({ costUsd: 0.02, tokensIn: 20, tokensOut: 10 })
    const majority = await gw.generate({ model: 'va', prompt: 'x', policy: { strategy: 'consensus', models: ['va', 'vb'], mode: 'majority' } }).catch((e) => e)
    expect(paidOf(majority)?.costUsd).toBeCloseTo(0.02, 10)
    const judged = await gw.generate({ model: 'va', prompt: 'x', policy: { strategy: 'consensus', models: ['va', 'vb'], judge: 'vj', mode: 'majority' } }).catch((e) => e)
    expect(judged.message).toMatch(/judge is down/)
    expect(paidOf(judged)?.costUsd).toBeCloseTo(0.02, 10)
  })

  it('says nothing was spent when no model answered', async () => {
    const down: ModelProvider = { name: 'vd', supports: (m) => m.startsWith('vd'), async generate() { throw new Error('down') } }
    const gw = new ModelGateway([down])
    const e = await gw.generate({ model: 'vd1', prompt: 'x', policy: { strategy: 'consensus', models: ['vd1', 'vd2'], mode: 'majority' } }).catch((e) => e)
    expect(paidOf(e)).toBeUndefined()
  })

  it('is on the run, on the box and on the day of the tenant, as the provider charged it', async () => {
    const ask = defineComponent({
      kind: 'code',
      name: 'code/ask',
      config: z.object({}),
      input: z.object({ n: z.number() }),
      output: z.object({ answer: z.string() }),
      async run({ ctx }) {
        const r = await (ctx as any).model.generate({ model: 'va', prompt: 'which?', policy: { strategy: 'consensus', models: ['va', 'vb'], mode: 'unanimous' } })
        return { answer: String((r.json as any).answer) }
      },
    })
    const p = await miniPlatform([manual, ask], { extraProviders: [voter('va', 'A'), voter('vb', 'B')] })
    await deploy(p, `
workflow: voter
nodes:
  start: { use: triggers/manual }
  ask: { use: code/ask, in: { n: $.trigger.n }, tries: 1 }
edges:
  - start -> ask
`)
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'voter', input: { n: 1 }, triggerKind: 'api' })
    const r = await p.engine.process(T, runId)
    expect(r.status).toBe('failed')
    const db = p.root.forTenant(T)
    expect(Number((await db.query('select cost_usd from runs where id = $1', [runId]))[0].cost_usd)).toBeCloseTo(0.02, 10)
    const box = (await db.query(`select cost_usd, tokens_in, tokens_out from node_runs where run_id = $1 and node_id = 'ask'`, [runId]))[0]
    expect(Number(box.cost_usd)).toBeCloseTo(0.02, 10)
    expect([box.tokens_in, box.tokens_out]).toEqual([20, 10])
    expect(Number((await db.query('select cost_usd from usage_daily'))[0].cost_usd)).toBeCloseTo(0.02, 10)
    await p.close()
  })

  it('counts what a failed call cost against the cost limit of the run', async () => {
    const ask = defineComponent({
      kind: 'code', name: 'code/ask', config: z.object({}), input: z.object({ n: z.number() }), output: z.object({ n: z.number() }),
      async run({ ctx }) {
        await (ctx as any).model.generate({ model: 'va', prompt: 'which?', policy: { strategy: 'consensus', models: ['va', 'vb'], mode: 'unanimous' } }).catch(() => {})
        // one more cent: the run is over its limit only if the two cents of the vote were counted
        await (ctx as any).model.generate({ model: 'va', prompt: 'again' })
        return { n: 1 }
      },
    })
    const p = await miniPlatform([manual, ask], { extraProviders: [voter('va', 'A'), voter('vb', 'B')] })
    await p.services.budgets.set(T, 'run', { maxCostUsd: 0.015 })
    await deploy(p, `
workflow: capped
nodes:
  start: { use: triggers/manual }
  ask: { use: code/ask, in: { n: $.trigger.n }, tries: 1 }
edges:
  - start -> ask
`)
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'capped', input: { n: 1 }, triggerKind: 'api' })
    await p.engine.process(T, runId)
    const run = (await p.root.forTenant(T).query('select status, error from runs where id = $1', [runId]))[0]
    expect(run.status).toBe('failed')
    expect(String(run.error)).toMatch(/over the run limit/)
    await p.close()
  })
})
