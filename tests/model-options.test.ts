import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AnthropicProvider, OpenAICompatProvider } from '@ap/adapters'

/** A stand-in for the providers' HTTP APIs. `answer` decides each reply from the request body. */
let server: Server
let base: string
let seen: any[] = []
let answer: (body: any) => { status?: number; json: unknown }

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw)
      seen.push(body)
      const a = answer(body)
      res.writeHead(a.status ?? 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(a.json))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => void server.close(() => r())))
beforeEach(() => (seen = []))

const claude = () => new AnthropicProvider({ apiKey: async () => 'test-key', baseUrl: base })
const chat = (name = 'compatible') => new OpenAICompatProvider({ name, baseUrl: base, apiKey: async () => 'test-key', models: () => true })
const said = (text: string, usage: object = { input_tokens: 10, output_tokens: 5 }, stop = 'end_turn') => ({ json: { content: [{ type: 'text', text }], stop_reason: stop, usage } })
const chatSaid = (content: string, usage: object = { prompt_tokens: 10, completion_tokens: 5 }) => ({ json: { choices: [{ message: { content } }], usage } })
const badRequest = (message: string, extra: object = {}) => ({ status: 400, json: { type: 'error', error: { type: 'invalid_request_error', message, ...extra } } })
const schema = { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] }

/** What the newest Claude models do: no temperature, no forced tool. */
const strictClaude = (body: any) => {
  if (body.temperature !== undefined) return badRequest('`temperature` is deprecated for this model.')
  if (body.tool_choice && body.tool_choice.type !== 'auto') return badRequest('tool_choice forces tool use is not compatible with this model.')
  return { json: { content: [{ type: 'thinking', thinking: '' }, { type: 'tool_use', name: 'structured_output', input: { label: 'order' } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } } }
}

describe('request options follow what the model takes', () => {
  it('asks a newer Claude model without temperature or a forced tool, and succeeds first time', async () => {
    answer = strictClaude
    const r = await claude().generate({ model: 'claude-sonnet-5-6', prompt: 'classify', schema })
    expect(r.json).toEqual({ label: 'order' })
    expect(seen).toHaveLength(1)
    expect(seen[0].temperature).toBeUndefined()
    expect(seen[0].tool_choice).toEqual({ type: 'auto' })
    expect(seen[0].tools[0].name).toBe('structured_output')
    // thinking is on by default on these models and counts toward the limit
    expect(seen[0].max_tokens).toBeGreaterThanOrEqual(16_000)
  })

  it('does not send either to a Claude model it has never heard of', async () => {
    answer = strictClaude
    await claude().generate({ model: 'claude-opus-9', prompt: 'classify', schema, temperature: 0.2 })
    expect(seen).toHaveLength(1)
  })

  it('keeps temperature 0 and the forced tool for an older Claude model', async () => {
    answer = () => said('{"label":"order"}')
    await claude().generate({ model: 'claude-haiku-4-5', prompt: 'classify', schema })
    expect(seen[0].temperature).toBe(0)
    expect(seen[0].tool_choice).toEqual({ type: 'tool', name: 'structured_output' })
    expect(seen[0].max_tokens).toBe(4096)
  })

  it('drops an option the provider refuses, retries once, and remembers it for that model', async () => {
    answer = strictClaude
    const r = await claude().generate({ model: 'claude-sonnet-4-6', prompt: 'classify', schema })
    expect(r.json).toEqual({ label: 'order' })
    expect(seen).toHaveLength(3) // as listed, without temperature, without the forced tool
    seen = []
    await claude().generate({ model: 'claude-sonnet-4-6', prompt: 'classify again', schema })
    expect(seen).toHaveLength(1)
  })

  it('does not retry a refusal that is about something else', async () => {
    answer = () => badRequest('Your credit balance is too low.')
    await expect(claude().generate({ model: 'claude-haiku-4-5', prompt: 'x' })).rejects.toThrow(/anthropic 400/)
    await expect(chat().generate({ model: 'some-model', prompt: 'x' })).rejects.toThrow(/compatible 400/)
    expect(seen).toHaveLength(2)
  })

  it('says why there is no answer instead of returning an empty one', async () => {
    answer = () => ({ json: { content: [{ type: 'thinking', thinking: '' }], stop_reason: 'max_tokens', usage: { input_tokens: 10, output_tokens: 100 } } })
    await expect(claude().generate({ model: 'claude-sonnet-5-6', prompt: 'x', maxTokens: 100 })).rejects.toThrow(/answer limit of 100 tokens/)
    answer = () => said('', { input_tokens: 10, output_tokens: 0 }, 'refusal')
    await expect(claude().generate({ model: 'claude-sonnet-5-6', prompt: 'x' })).rejects.toThrow(/declined to answer/)
  })

  it('leaves temperature out for OpenAI reasoning models', async () => {
    answer = () => chatSaid('ok')
    await chat('openai').generate({ model: 'gpt-6.2-sol', prompt: 'x' })
    expect(seen[0].temperature).toBeUndefined()
    await chat('openai').generate({ model: 'gpt-4.1-mini', prompt: 'x' })
    expect(seen[1].temperature).toBe(0)
  })

  it('retries an OpenAI-compatible server without the options it refuses, and never repeats its error body', async () => {
    answer = (body) => {
      if (body.temperature !== undefined) return badRequest("Unsupported value: 'temperature' does not support 0. SECRET-ECHO", { param: 'temperature', code: 'unsupported_value' })
      if (body.max_tokens !== undefined) return badRequest("Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead.", { param: 'max_tokens' })
      return chatSaid('fine')
    }
    const r = await chat().generate({ model: 'strict-model', prompt: 'x', maxTokens: 50 })
    expect(r.text).toBe('fine')
    expect(seen).toHaveLength(3)
    expect(seen[2]).toMatchObject({ max_completion_tokens: 50 })
    expect(seen[2].temperature).toBeUndefined()
    answer = () => badRequest('SECRET-ECHO')
    await expect(chat().generate({ model: 'other-model', prompt: 'x' })).rejects.toThrow(expect.objectContaining({ message: expect.not.stringContaining('SECRET-ECHO') }))
  })

  it('does not give up an option for the model because one request’s value was refused', async () => {
    const nested = { type: 'object', properties: { a: { type: 'object', properties: {} } }, required: ['a'] }
    answer = () => badRequest("Invalid schema for response_format 'structured_output': 'additionalProperties' is required.", { param: 'response_format' })
    await expect(chat().generate({ model: 'picky', prompt: 'x', schema: nested })).rejects.toThrow(/compatible 400/)
    answer = () => badRequest('max_tokens is too large: 900000.', { param: 'max_tokens', code: 'invalid_value' })
    await expect(chat().generate({ model: 'picky', prompt: 'x', maxTokens: 900_000 })).rejects.toThrow(/compatible 400/)
    expect(seen).toHaveLength(2)
    answer = () => chatSaid('{"label":"order"}')
    await chat().generate({ model: 'picky', prompt: 'x', schema, maxTokens: 50 })
    expect(seen[2].response_format.type).toBe('json_schema')
    expect(seen[2].max_tokens).toBe(50)
  })

  it('leaves structured output off only for the request a server could not take it on', async () => {
    answer = (body) => (body.response_format ? badRequest('response_format is not supported.', { param: 'response_format' }) : chatSaid('{"label":"order"}'))
    await chat().generate({ model: 'plain-model', prompt: 'x', schema })
    await chat().generate({ model: 'plain-model', prompt: 'x', schema })
    expect(seen.map((b) => !!b.response_format)).toEqual([true, false, true, false])
  })

  it('turns the provider saying the input is too long into a plain message with its figures', async () => {
    answer = () => badRequest('prompt is too long: 210000 tokens > 200000 maximum')
    await expect(claude().generate({ model: 'claude-haiku-4-5', prompt: 'x' })).rejects.toThrow(/input is too large for claude-haiku-4-5.*210,000 tokens.*at most 200,000/i)
    answer = () => badRequest("This model's maximum context length is 8192 tokens. However, your messages resulted in 10000 tokens. SECRET-ECHO", { code: 'context_length_exceeded' })
    const e = await chat().generate({ model: 'small', prompt: 'x' }).catch((x) => x)
    expect(e.message).toMatch(/input is too large for small.*10,000 tokens.*at most 8,192/i)
    expect(e.message).not.toContain('SECRET-ECHO')
    answer = () => badRequest('prompt is too long')
    await expect(chat().generate({ model: 'small', prompt: 'x' })).rejects.toThrow(/refused it as longer than the model takes\. /)
    expect(seen).toHaveLength(3)
  })
})

describe('prompt caching', () => {
  it('marks the system text and the fixed opening of the prompt as cacheable', async () => {
    answer = () => said('ok')
    await claude().generate({ model: 'claude-sonnet-5-6', system: 'Rules.', prompt: 'Fixed opening. Order 41.', cachePrefixChars: 15 })
    expect(seen[0].system).toEqual([{ type: 'text', text: 'Rules.', cache_control: { type: 'ephemeral' } }])
    expect(seen[0].messages[0].content).toEqual([
      { type: 'text', text: 'Fixed opening. ', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Order 41.' },
    ])
  })

  it('sends the prompt as one string when nothing in it is known to repeat', async () => {
    answer = () => said('ok')
    await claude().generate({ model: 'claude-sonnet-5-6', prompt: 'Order 41.' })
    expect(seen[0].messages[0].content).toBe('Order 41.')
    expect(seen[0].system).toBeUndefined()
  })

  it('counts cached input in tokensIn and reports the cached part, for all three usage shapes', async () => {
    answer = () => said('ok', { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 70, output_tokens: 5 })
    expect(await claude().generate({ model: 'claude-sonnet-5-6', prompt: 'x' })).toMatchObject({ tokensIn: 100, cachedTokens: 70, cacheWriteTokens: 20 })
    answer = () => chatSaid('ok', { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 70, cache_write_tokens: 20 } })
    expect(await chat('openai').generate({ model: 'gpt-6.2-sol', prompt: 'x' })).toMatchObject({ tokensIn: 100, cachedTokens: 70, cacheWriteTokens: 20 })
    answer = () => chatSaid('ok', { prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 64, prompt_cache_miss_tokens: 36 })
    expect(await chat('deepseek').generate({ model: 'deepseek-flash', prompt: 'x' })).toMatchObject({ tokensIn: 100, cachedTokens: 64 })
  })
})
