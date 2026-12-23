import { describe, expect, it } from 'vitest'
import { FakeProvider, ModelGateway, type ModelInfo } from '@ap/adapters'
import { InputTooLarge, estimateTokens, modelFacts } from '@ap/core'
import type { ModelProvider, ModelRequest, ModelResponse } from '@ap/ports'

const catalog = (rows: Record<string, ModelInfo>) => async (model: string) => rows[model]
const price = { inputPerMTok: 2, outputPerMTok: 10 }
/** 4,000 characters are about 1,000 tokens. */
const big = 'x'.repeat(40_000)

/** A provider that answers every call with the same usage figures. */
function usage(u: Partial<ModelResponse>, calls: ModelRequest[] = []): ModelProvider {
  return {
    name: 'stub',
    supports: () => true,
    async generate(req) {
      calls.push(req)
      return { text: 'ok', model: req.model, provider: 'stub', tokensIn: 1000, tokensOut: 100, costUsd: 0, ...u }
    },
  }
}

describe('input size against the model', () => {
  it('fails before any call, naming the size and the limit', async () => {
    const fake = new FakeProvider(() => 'ok')
    const g = new ModelGateway([fake], catalog({ 'fake-small': { ...price, contextWindow: 8000 } }))
    const e = await g.generate({ model: 'fake-small', prompt: big }).catch((x) => x)
    expect(e).toBeInstanceOf(InputTooLarge)
    expect(e.message).toMatch(/fake-small.*about 10,000 tokens.*at most 8,000/)
    expect(fake.calls).toHaveLength(0)
  })

  it('knows the published limit of a listed model without a catalog entry', async () => {
    const calls: ModelRequest[] = []
    const g = new ModelGateway([usage({}, calls)])
    await expect(g.generate({ model: 'claude-haiku-4-5', prompt: 'x'.repeat(900_000) })).rejects.toThrow(/at most 200,000/)
    expect(calls).toHaveLength(0)
    await g.generate({ model: 'claude-sonnet-5-6', prompt: 'x'.repeat(900_000) })
    expect(calls).toHaveLength(1)
  })

  it('goes to the model’s fallback when that one takes it', async () => {
    const fake = new FakeProvider(() => 'ok')
    const g = new ModelGateway([fake], catalog({ 'fake-small': { ...price, contextWindow: 8000, fallback: 'fake-big' }, 'fake-big': { ...price, contextWindow: 100_000 } }))
    const r = await g.generate({ model: 'fake-small', prompt: big })
    expect(r.model).toBe('fake-big')
    expect(r.fallbackReason).toMatch(/too large for fake-small/)
    expect(fake.calls.map((c) => c.model)).toEqual(['fake-big'])
  })

  it('reports the real failure when another candidate failed for another reason', async () => {
    const fake = new FakeProvider(() => {
      throw new Error('boom')
    })
    const g = new ModelGateway([fake], catalog({ 'fake-small': { ...price, contextWindow: 8000 } }))
    await expect(g.generate({ model: 'fake-small', prompt: big, policy: { strategy: 'fallback', models: ['fake-other', 'fake-small'] } })).rejects.toThrow('boom')
  })

  it('does not count a too-long refusal against the circuit breaker, even though the sizes look like error codes', async () => {
    let n = 0
    const provider: ModelProvider = {
      name: 'stub',
      supports: () => true,
      async generate(req) {
        n++
        throw new InputTooLarge(req.model, 500, 503, true)
      },
    }
    const g = new ModelGateway([provider], undefined, { retries: 3, failureThreshold: 1, sleep: async () => {} })
    await expect(g.generate({ model: 'm', prompt: 'x' })).rejects.toThrow(InputTooLarge)
    await expect(g.generate({ model: 'm', prompt: 'x' })).rejects.toThrow(InputTooLarge)
    expect(n).toBe(2)
  })

  it('matches listed models by whole name parts only', () => {
    expect(modelFacts('claude-sonnet-4-5-20250929').maxInput).toBe(200_000)
    expect(modelFacts('gpt-5-mini').maxInput).toBe(272_000)
    expect(modelFacts('gpt-5.7').maxInput).toBeUndefined()
    expect(modelFacts('claude-opus-9')).toMatchObject({ temperature: false, forcedTool: false })
    expect(estimateTokens({ prompt: 'abcd', system: 'abcd' })).toBe(2)
  })
})

describe('the price of cached input', () => {
  it('charges cache reads and writes at their own price', async () => {
    const g = new ModelGateway([usage({ cachedTokens: 600, cacheWriteTokens: 200 })], catalog({ 'claude-sonnet-5-6': price }))
    const r = await g.generate({ model: 'claude-sonnet-5-6', prompt: 'x' })
    // 200 plain + 600 read at 0.05 + 200 written at 1.25, all at $2; 100 out at $10
    expect(r.costUsd).toBeCloseTo(((200 + 600 * 0.05 + 200 * 1.25) * 2 + 100 * 10) / 1e6, 12)
  })

  it('charges full price for a model whose cache price is not known', async () => {
    const g = new ModelGateway([usage({ cachedTokens: 600 })], catalog({ 'some-model': price }))
    const r = await g.generate({ model: 'some-model', prompt: 'x' })
    expect(r.costUsd).toBeCloseTo((1000 * 2 + 100 * 10) / 1e6, 12)
  })

  it('adds up cached tokens over a consensus and its judge', async () => {
    const g = new ModelGateway([usage({ cachedTokens: 600, cacheWriteTokens: 200, json: { winner: 0 } })])
    const r = await g.generate({ model: 'a', prompt: 'x', policy: { strategy: 'consensus', models: ['a', 'b'], judge: 'c', mode: 'majority' } })
    expect(r).toMatchObject({ tokensIn: 3000, cachedTokens: 1800, cacheWriteTokens: 600 })
  })
})
