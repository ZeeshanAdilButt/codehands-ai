import { AnthropicProvider, ModelGateway, OpenAICompatProvider } from '@ap/adapters'
import type { ModelProvider } from '@ap/ports'

/**
 * Opt-in live provider smoke check for ModelGateway strategies (single, fallback, cascade, consensus)
 * and structured JSON output. Never runs in `pnpm test`; gated behind ANTHROPIC_API_KEY / OPENAI_API_KEY.
 *
 * Usage:
 *   ANTHROPIC_API_KEY=... pnpm verify:models
 *   OPENAI_API_KEY=... pnpm verify:models
 */
async function main() {
  const anthropicKey = process.env.ANTHROPIC_API_KEY
  const openaiKey = process.env.OPENAI_API_KEY
  if (!anthropicKey && !openaiKey) {
    console.log('verify:models skipped (set ANTHROPIC_API_KEY and/or OPENAI_API_KEY to run live checks).')
    return
  }

  const providers: ModelProvider[] = []
  const models: string[] = []
  if (anthropicKey) {
    providers.push(new AnthropicProvider({ apiKey: async () => anthropicKey }))
    models.push(process.env.ANTHROPIC_TEST_MODEL ?? 'claude-3-5-haiku-latest')
  }
  if (openaiKey) {
    providers.push(
      new OpenAICompatProvider({
        name: 'openai',
        baseUrl: process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
        apiKey: async () => openaiKey,
        models: (m) => /^(gpt|o\d)/.test(m),
      }),
    )
    models.push(process.env.OPENAI_TEST_MODEL ?? 'gpt-4o-mini')
  }

  const gw = new ModelGateway(providers)
  const schema = {
    type: 'object',
    properties: { label: { type: 'string', enum: ['order', 'other'] } },
    required: ['label'],
  }

  console.log(`Testing live providers with models: ${models.join(', ')}`)

  const single = await gw.generate({
    model: models[0],
    prompt: 'Classify this message: "Please send 10 widgets, PO #123".',
    schema,
    meta: { tenantId: 'live-verify' },
  })
  console.log('1. single + schema:', { model: single.model, provider: single.provider, json: single.json, tokensIn: single.tokensIn, tokensOut: single.tokensOut, latencyMs: single.latencyMs })

  const fallback = await gw.generate({
    model: 'nonexistent-model',
    prompt: 'Classify this message: "Hello, what are your hours?".',
    schema,
    policy: { strategy: 'fallback', models: ['nonexistent-model', models[0]] },
    meta: { tenantId: 'live-verify' },
  })
  console.log('2. fallback:', { model: fallback.model, triedModels: fallback.triedModels, fallbackReason: fallback.fallbackReason, json: fallback.json })

  const cascade = await gw.generate({
    model: models[0],
    prompt: 'Classify this message: "Invoice attached for order 99".',
    schema,
    policy: { strategy: 'cascade', tiers: [{ model: models[0], maxTries: 1 }, { model: models[models.length - 1], maxTries: 1 }] },
    meta: { tenantId: 'live-verify', attempt: 2 },
  })
  console.log('3. cascade (attempt 2):', { model: cascade.model, strategy: cascade.strategy, json: cascade.json })

  if (models.length >= 2) {
    const consensus = await gw.generate({
      model: models[0],
      prompt: 'Classify this message: "Please send 5 units, PO-77".',
      schema,
      policy: { strategy: 'consensus', models: [models[0], models[1]], judge: models[0], mode: 'majority' },
      meta: { tenantId: 'live-verify' },
    })
    console.log('4. consensus + judge:', { model: consensus.model, triedModels: consensus.triedModels, json: consensus.json, tokensIn: consensus.tokensIn, tokensOut: consensus.tokensOut })
  } else {
    console.log('4. consensus skipped (provide both ANTHROPIC_API_KEY and OPENAI_API_KEY to test cross-provider consensus).')
  }
}

main().catch((e) => {
  console.error('verify:models failed:', e)
  process.exit(1)
})
