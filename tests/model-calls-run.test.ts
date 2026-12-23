import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { z } from 'zod'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AnthropicProvider } from '@ap/adapters'
import type { Platform } from '@ap/control-api'
import { defineComponent } from '@ap/components'
import { T, deploy, manual, miniPlatform, runOnce } from './helpers.ts'

/** A box that reads a stored prompt and asks a model, on a stand-in for the Anthropic API. */
const ask = defineComponent({
  kind: 'agent',
  name: 'agents/ask',
  config: z.object({ roleModel: z.string(), padding: z.number().default(0) }),
  input: z.object({ n: z.number() }),
  output: z.object({ said: z.string() }),
  async run({ input, config, ctx }) {
    const prompt = await ctx.prompt('ask.main', { n: input.n })
    const r = await ctx.model.generate({ model: config.roleModel, prompt: prompt.text + 'x'.repeat(config.padding) })
    return { said: r.text }
  },
})

const workflow = (name: string, config: string) => `
workflow: ${name}
nodes:
  t: { use: triggers/manual }
  a:
    use: agents/ask
    config: ${config}
    in: { n: $.trigger.n }
edges:
  - t -> a
`

let server: Server
let p: Platform
const seen: any[] = []

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      seen.push(JSON.parse(raw))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 700, output_tokens: 50 } }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  p = await miniPlatform([manual, ask], { extraProviders: [new AnthropicProvider({ apiKey: async () => 'test-key', baseUrl })] })
  await p.services.prompts.addVersion(T, 'ask.main', 'Always answer in one word. The number is {{n}}.')
  await p.services.admin.upsertModel(T, { name: 'claude-sonnet-5-6', provider: 'anthropic', inputPerMTok: 2, outputPerMTok: 10 })
  await p.services.admin.upsertModel(T, { name: 'claude-tiny', provider: 'anthropic', inputPerMTok: 1, outputPerMTok: 5, contextWindow: 1000 })
}, 120000)
afterAll(async () => {
  await p.close()
  await new Promise<void>((r) => void server.close(() => r()))
})

describe('model calls made by a run', () => {
  it('caches the fixed opening of the stored prompt, and records the cached tokens and their cost', async () => {
    await deploy(p, workflow('cached', '{ roleModel: claude-sonnet-5-6 }'))
    const run = await runOnce(p, 'cached', { n: 7 })
    expect(run.run.status).toBe('finished')
    expect(seen.at(-1).messages[0].content).toEqual([
      { type: 'text', text: 'Always answer in one word. The number is ', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: '7.' },
    ])
    // 100 plain + 700 read at 0.05 + 200 written at 1.25, at $2; 50 out at $10
    const cost = ((100 + 700 * 0.05 + 200 * 1.25) * 2 + 50 * 10) / 1e6
    const box = run.nodes.find((n) => n.nodeId === 'a')!
    expect(box).toMatchObject({ tokensIn: 1000, cachedTokens: 700, cacheWriteTokens: 200, tokensOut: 50 })
    expect(box.costUsd).toBeCloseTo(cost, 12)
    const costs = await p.quality.costs.dashboard(T)
    expect(costs.perModel).toContainEqual(expect.objectContaining({ model: 'claude-sonnet-5-6', tokensIn: 1000, cachedTokens: 700, cacheWriteTokens: 200 }))

    const calls = seen.length
    const again = await p.engine.replay({ tenantId: T, sourceRunId: run.run.id })
    expect((await p.services.runs.get(T, again.runId))!.run.status).toBe('finished')
    expect(seen.length).toBe(calls)
  })

  it('fails a box whose input is too large once, with no call, and still honours on_fail', async () => {
    const calls = seen.length
    await deploy(p, workflow('toobig', '{ roleModel: claude-tiny, padding: 8000, tries: 3 }'))
    const run = await runOnce(p, 'toobig', { n: 1 })
    expect(run.run.status).toBe('failed')
    expect(run.run.error).toMatch(/failed after 1 try: The input is too large for claude-tiny: about 2,0\d\d tokens, and the model takes at most 1,000/)
    expect(run.events.filter((e) => e.type === 'node.retried')).toHaveLength(0)
    await deploy(p, workflow('toobig-skip', '{ roleModel: claude-tiny, padding: 8000, on_fail: skip, retry_for: 1h }'))
    expect((await runOnce(p, 'toobig-skip', { n: 1 })).run.status).toBe('finished')
    expect(seen.length).toBe(calls)
  })
})
