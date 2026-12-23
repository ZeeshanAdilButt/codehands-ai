import { InputTooLarge, estimateTokens, modelFacts } from '@ap/core'
import type { ModelProvider, ModelRequest, ModelResponse } from '@ap/ports'
import type { FetchLike } from '../http/http.ts'

export type FakeHandler = (req: ModelRequest) => unknown | Promise<unknown>

/**
 * The provider used in every test and demo. The handler plays the model: it gets the request and returns
 * text or an object (which is written as JSON). Counts calls so tests can prove nothing paid was called.
 */
export class FakeProvider implements ModelProvider {
  name = 'fake'
  calls: ModelRequest[] = []
  constructor(private handler: FakeHandler, private prefix = 'fake') {}
  supports(model: string) {
    return model.startsWith(this.prefix)
  }
  async generate(req: ModelRequest): Promise<ModelResponse> {
    this.calls.push(req)
    const out = await this.handler(req)
    const text = typeof out === 'string' ? out : JSON.stringify(out)
    const tokensIn = Math.ceil((req.prompt.length + (req.system?.length ?? 0)) / 4)
    const tokensOut = Math.ceil(text.length / 4)
    return { text, json: typeof out === 'string' ? tryJson(text) : out, model: req.model, provider: 'fake', tokensIn, tokensOut, costUsd: 0 }
  }
}

export function tryJson(text: string): unknown {
  const t = text.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)```$/.exec(t)
  const body = fenced ? fenced[1] : t
  try {
    return JSON.parse(body)
  } catch {
    const m = /\{[\s\S]*\}|\[[\s\S]*\]/.exec(body)
    if (m) {
      try {
        return JSON.parse(m[0])
      } catch {
        return undefined
      }
    }
    return undefined
  }
}

const jsonInstruction = (schema: unknown) => `\n\nAnswer with one JSON value only, no other text. It must follow this JSON schema:\n${JSON.stringify(schema)}`
/** Asked for in words when the model refuses a `tool_choice` that forces the tool. */
const toolInstruction = (schema: unknown) => `\n\nGive your answer by calling the structured_output tool once. It must follow this JSON schema:\n${JSON.stringify(schema)}`

function asObjectSchema(schema: unknown): Record<string, unknown> | undefined {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return undefined
  const s = schema as Record<string, unknown>
  if (s.type === 'object' || s.properties) return s
  return undefined
}

function isStrictObjectSchema(schema: Record<string, unknown>): boolean {
  const props = schema.properties
  if (!props || typeof props !== 'object' || Array.isArray(props)) return false
  const keys = Object.keys(props)
  const req = Array.isArray(schema.required) ? schema.required : []
  return keys.every((k) => req.includes(k))
}

/**
 * Request options a provider has refused for a model at an endpoint, so later calls leave them out at once.
 * Shared, because a provider object may live for one call only.
 */
const refusals = new Map<string, Set<string>>()
function refusedFor(endpoint: string, model: string): Set<string> {
  const key = `${endpoint} ${model}`
  let set = refusals.get(key)
  if (!set) refusals.set(key, (set = new Set()))
  return set
}

/** The wording providers use when the input does not fit. */
const TOO_LONG = /prompt is too long|maximum context length|context[ _]length[ _]exceeded|exceeds? context limit|context window/i

/** The `error` object of an error body, whatever else the body is. */
function errorOf(raw: string): { message: string; param?: string; code?: string } {
  try {
    const e = JSON.parse(raw)?.error
    const word = (v: unknown) => (typeof v === 'string' ? v : undefined)
    return { message: word(e?.message) ?? '', param: word(e?.param), code: word(e?.code) }
  } catch {
    return { message: '' }
  }
}

const usedCache = (read: number, written: number) => ({ ...(read ? { cachedTokens: read } : {}), ...(written ? { cacheWriteTokens: written } : {}) })

/** Anthropic Messages API. Real network calls; never run in tests (tests pass a stub fetch or a local `baseUrl`). */
export class AnthropicProvider implements ModelProvider {
  name = 'anthropic'
  constructor(private o: { apiKey: () => Promise<string | undefined>; baseUrl?: string; fetch?: FetchLike }) {}
  supports(model: string) {
    return model.startsWith('claude')
  }
  async generate(req: ModelRequest): Promise<ModelResponse> {
    const key = await this.o.apiKey()
    if (!key) throw new Error('anthropic: no API key in the vault')
    const f: FetchLike = this.o.fetch ?? (globalThis.fetch as any)
    const endpoint = this.o.baseUrl ?? 'https://api.anthropic.com'
    const facts = modelFacts(req.model)
    const refused = refusedFor(endpoint, req.model)
    const objSchema = asObjectSchema(req.schema)
    const maxTokens = req.maxTokens ?? facts.defaultMaxTokens
    let raw: string
    let status: number
    for (;;) {
      const forced = facts.forcedTool && !refused.has('tool_choice')
      const sampling = facts.temperature && !refused.has('temperature')
      const suffix = !req.schema ? '' : objSchema && !forced ? toolInstruction(req.schema) : jsonInstruction(req.schema)
      // a breakpoint after the fixed opening: what follows it changes from call to call and is never written to the cache
      const head = req.prompt.slice(0, req.cachePrefixChars ?? 0)
      const tail = req.prompt.slice(head.length) + suffix
      const mark = { cache_control: { type: 'ephemeral' } }
      const res = await f(endpoint + '/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: req.model,
          max_tokens: maxTokens,
          ...(sampling ? { temperature: req.temperature ?? 0 } : {}),
          // below the model's smallest cacheable length the mark does nothing and costs nothing
          ...(req.system ? { system: [{ type: 'text', text: req.system, ...mark }] } : {}),
          ...(objSchema
            ? {
                tools: [{ name: 'structured_output', description: 'Return the exact structured JSON result.', input_schema: objSchema }],
                tool_choice: forced ? { type: 'tool', name: 'structured_output' } : { type: 'auto' },
              }
            : {}),
          messages: [{ role: 'user', content: head.trim() && tail.trim() ? [{ type: 'text', text: head, ...mark }, { type: 'text', text: tail }] : req.prompt + suffix }],
        }),
      })
      raw = await res.text()
      status = res.status
      if (status !== 400) break
      const { message } = errorOf(raw)
      if (TOO_LONG.test(message)) throw new InputTooLarge(req.model, estimateTokens(req), facts.maxInput, true)
      // each turn of this loop leaves one more option out, so it ends
      if (sampling && message.includes('temperature')) refused.add('temperature')
      else if (objSchema && forced && message.includes('tool_choice')) refused.add('tool_choice')
      else break
    }
    if (status >= 300) throw new Error(`anthropic ${status}: ${raw.slice(0, 300)}`)
    const j = JSON.parse(raw)
    const blocks = Array.isArray(j.content) ? j.content : []
    const toolBlock = blocks.find((c: any) => c?.type === 'tool_use' && c?.name === 'structured_output')
    const text = toolBlock ? JSON.stringify(toolBlock.input ?? {}) : blocks.map((c: any) => c.text ?? '').join('')
    if (j.stop_reason === 'refusal') throw new Error(`anthropic: ${req.model} declined to answer (refusal).`)
    if (!toolBlock && !text.trim()) {
      throw new Error(j.stop_reason === 'max_tokens'
        ? `anthropic: ${req.model} used its whole answer limit of ${maxTokens} tokens before answering.`
        : `anthropic: ${req.model} returned no answer (stop reason ${j.stop_reason ?? 'unknown'}).`)
    }
    const json = toolBlock ? (toolBlock.input ?? {}) : req.schema ? tryJson(text) : undefined
    // `input_tokens` leaves out what was read from or written to the cache
    const read = j.usage?.cache_read_input_tokens ?? 0
    const written = j.usage?.cache_creation_input_tokens ?? 0
    const tokensIn = (j.usage?.input_tokens ?? 0) + read + written
    return { text, json, model: req.model, provider: 'anthropic', tokensIn, tokensOut: j.usage?.output_tokens ?? 0, costUsd: 0, ...usedCache(read, written) }
  }
}

/** Any OpenAI-compatible chat endpoint: OpenAI, OpenRouter, a local server. Never run in tests. */
export class OpenAICompatProvider implements ModelProvider {
  name: string
  constructor(private o: { name?: string; baseUrl: string; apiKey: () => Promise<string | undefined>; models: (m: string) => boolean; fetch?: FetchLike }) {
    this.name = o.name ?? 'openai-compatible'
  }
  supports(model: string) {
    return this.o.models(model)
  }
  async generate(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
    const key = await this.o.apiKey()
    const f: FetchLike = this.o.fetch ?? (globalThis.fetch as any)
    const endpoint = this.o.baseUrl.replace(/\/$/, '')
    const messages = [
      ...(req.system ? [{ role: 'system', content: req.system }] : []),
      { role: 'user', content: req.prompt + (req.schema ? jsonInstruction(req.schema) : '') },
    ]
    const objSchema = asObjectSchema(req.schema)
    // DeepSeek's Chat Completions API supports JSON object mode for structured replies.
    const responseFormat = objSchema && this.name !== 'deepseek'
      ? {
          type: 'json_schema',
          json_schema: {
            name: 'structured_output',
            ...(isStrictObjectSchema(objSchema) ? { strict: true, schema: { ...objSchema, additionalProperties: objSchema.additionalProperties ?? false } } : { schema: objSchema }),
          },
        }
      : req.schema
        ? { type: 'json_object' }
        : undefined
    // other servers that take OpenAI's requests name their models as they like, so only OpenAI's own are looked up
    const reasoning = this.name === 'openai' && !modelFacts(req.model).temperature
    const refused = refusedFor(endpoint, req.model)
    let raw: string
    let status: number
    for (;;) {
      const body: Record<string, unknown> = {
        model: req.model,
        messages,
        ...(reasoning || refused.has('temperature') ? {} : { temperature: req.temperature ?? 0 }),
        ...(req.seed === undefined || refused.has('seed') ? {} : { seed: req.seed }),
        ...(req.maxTokens === undefined ? {} : { [reasoning || refused.has('max_tokens') ? 'max_completion_tokens' : 'max_tokens']: req.maxTokens }),
        ...(!responseFormat || refused.has('response_format') ? {} : { response_format: responseFormat }),
      }
      const res = await f(endpoint + '/chat/completions', {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify(body),
      })
      raw = await res.text()
      status = res.status
      if (status !== 400 && status !== 422) break
      const error = errorOf(raw)
      if (error.code === 'context_length_exceeded' || TOO_LONG.test(error.message)) throw new InputTooLarge(req.model, estimateTokens(req), modelFacts(req.model).maxInput, true)
      const option = ['temperature', 'seed', 'max_tokens', 'response_format'].find((o) => o in body && (error.param ? error.param === o : error.message.includes(o)))
      if (!option) break
      refused.add(option)
    }
    // A gateway can echo Authorization or prompt data in its error body.
    if (status >= 300) {
      const reason = [401, 403].includes(status) ? 'Check the API key and model access.' :
        status === 429 ? 'Rate limit reached. Try again later.' : 'Check the model, endpoint and account balance.'
      throw new Error(`${this.name} ${status}. ${reason}`)
    }
    let j
    try { j = JSON.parse(raw) } catch { throw new Error(`${this.name} returned an invalid Chat Completions response.`) }
    const text = j?.choices?.[0]?.message?.content
    if (typeof text !== 'string' || !text.trim()) throw new Error(`${this.name} returned no answer. Check the model and token limit.`)
    // `prompt_tokens` already includes the cached part; DeepSeek also names it its own way
    const read = j.usage?.prompt_tokens_details?.cached_tokens ?? j.usage?.prompt_cache_hit_tokens ?? 0
    const written = j.usage?.prompt_tokens_details?.cache_write_tokens ?? 0
    return { text, json: req.schema ? tryJson(text) : undefined, model: req.model, provider: this.name, tokensIn: j.usage?.prompt_tokens ?? 0, tokensOut: j.usage?.completion_tokens ?? 0, costUsd: 0, ...usedCache(read, written) }
  }
}
