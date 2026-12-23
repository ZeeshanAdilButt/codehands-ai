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

/** Anthropic Messages API. Real network calls; never run in tests (tests pass a stub fetch). */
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
    const objSchema = asObjectSchema(req.schema)
    const res = await f((this.o.baseUrl ?? 'https://api.anthropic.com') + '/v1/messages', {
      method: 'POST',
      signal: req.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: req.model,
        max_tokens: req.maxTokens ?? 4096,
        temperature: req.temperature ?? 0,
        system: req.system,
        ...(objSchema
          ? {
              tools: [{ name: 'structured_output', description: 'Return the exact structured JSON result.', input_schema: objSchema }],
              tool_choice: { type: 'tool', name: 'structured_output' },
            }
          : {}),
        messages: [{ role: 'user', content: req.prompt + (req.schema ? jsonInstruction(req.schema) : '') }],
      }),
    })
    const raw = await res.text()
    if (res.status >= 300) throw new Error(`anthropic ${res.status}: ${raw.slice(0, 300)}`)
    const j = JSON.parse(raw)
    const blocks = Array.isArray(j.content) ? j.content : []
    const toolBlock = blocks.find((c: any) => c?.type === 'tool_use' && c?.name === 'structured_output')
    const text = toolBlock ? JSON.stringify(toolBlock.input ?? {}) : blocks.map((c: any) => c.text ?? '').join('')
    const json = toolBlock ? (toolBlock.input ?? {}) : req.schema ? tryJson(text) : undefined
    return { text, json, model: req.model, provider: 'anthropic', tokensIn: j.usage?.input_tokens ?? 0, tokensOut: j.usage?.output_tokens ?? 0, costUsd: 0 }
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
    const res = await f(this.o.baseUrl.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      redirect: 'error',
      signal: signal ?? req.signal,
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({
        model: req.model,
        messages,
        temperature: req.temperature ?? 0,
        ...(req.seed !== undefined ? { seed: req.seed } : {}),
        ...(this.name === 'openai' && /^(gpt-[5-9]|o\d)/.test(req.model)
          ? { max_completion_tokens: req.maxTokens }
          : { max_tokens: req.maxTokens }),
        ...(responseFormat ? { response_format: responseFormat } : {}),
      }),
    })
    const raw = await res.text()
    // A gateway can echo Authorization or prompt data in its error body.
    if (res.status >= 300) {
      const reason = [401, 403].includes(res.status) ? 'Check the API key and model access.' :
        res.status === 429 ? 'Rate limit reached. Try again later.' : 'Check the model, endpoint and account balance.'
      throw new Error(`${this.name} ${res.status}. ${reason}`)
    }
    let j
    try { j = JSON.parse(raw) } catch { throw new Error(`${this.name} returned an invalid Chat Completions response.`) }
    const text = j?.choices?.[0]?.message?.content
    if (typeof text !== 'string' || !text.trim()) throw new Error(`${this.name} returned no answer. Check the model and token limit.`)
    return { text, json: req.schema ? tryJson(text) : undefined, model: req.model, provider: this.name, tokensIn: j.usage?.prompt_tokens ?? 0, tokensOut: j.usage?.completion_tokens ?? 0, costUsd: 0 }
  }
}
