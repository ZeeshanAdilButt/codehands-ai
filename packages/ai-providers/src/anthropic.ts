import { buildFromChat } from './files.ts'
import { anthropicUsage } from './usage.ts'
import { ProviderError, type AiProvider, type BuildRequest, type BuildResult, type ChatRequest, type ChatResult, type Readiness } from './types.ts'

export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5-5'
/** The most one call can answer with. */
export const ANTHROPIC_MAX_TOKENS = 8192
/** About the smallest text a model caches (512 tokens). A shorter one is sent as it is. */
const CACHEABLE_CHARS = 2000

export interface AnthropicOptions {
  /** Called on every request so a key saved in settings is picked up at once. */
  apiKey: () => string | undefined | Promise<string | undefined>
  model: () => string | undefined
  baseUrl?: string
  fetch?: typeof fetch
}

/** Anthropic Messages API with the owner's own key. Tests point `baseUrl` at a local fake server. */
export class AnthropicApiProvider implements AiProvider {
  id = 'anthropic' as const
  label = 'Anthropic API key'
  constructor(private o: AnthropicOptions) {}

  async check(): Promise<Readiness> {
    const key = await this.o.apiKey()
    return {
      id: this.id,
      label: this.label,
      ready: !!key,
      detail: key ? `Key found (ends ${key.slice(-4)}). Model: ${this.o.model() || DEFAULT_ANTHROPIC_MODEL}. Press Test to make one small call.` : 'No key. Set ANTHROPIC_API_KEY or paste one in Settings.',
      buildMode: 'returns files',
      ...(key ? { login: { billing: 'api-key' as const, source: 'an Anthropic API key', summary: 'Billed to your Anthropic API key. Every call costs money at the API price.' } } : {}),
    }
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const key = await this.o.apiKey()
    if (!key) throw new ProviderError(this.id, 'There is no Anthropic API key. Set ANTHROPIC_API_KEY or paste one in Settings.')
    const started = Date.now()
    const f = this.o.fetch ?? fetch
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), req.timeoutMs ?? 180_000)
    req.signal?.addEventListener('abort', () => ctrl.abort())
    // the builder sends the same long instructions on every turn, so later turns read them from the cache
    const system = req.system.length < CACHEABLE_CHARS ? req.system : [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }]
    let res: Response
    try {
      res = await f((this.o.baseUrl ?? 'https://api.anthropic.com') + '/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: this.o.model() || DEFAULT_ANTHROPIC_MODEL, max_tokens: ANTHROPIC_MAX_TOKENS, system, messages: [{ role: 'user', content: req.prompt }] }),
        signal: ctrl.signal,
      })
    } catch (e) {
      throw new ProviderError(this.id, ctrl.signal.aborted ? 'The Anthropic API did not answer in time.' : `Could not reach the Anthropic API: ${(e as Error).message}`)
    } finally {
      clearTimeout(timer)
    }
    const raw = await res.text()
    if (res.status === 401) throw new ProviderError(this.id, 'Anthropic refused the key (401). Check that it is current.')
    if (res.status >= 300) throw new ProviderError(this.id, `Anthropic answered ${res.status}: ${raw.slice(0, 300)}`)
    const j = JSON.parse(raw)
    const text = (j.content ?? []).map((c: any) => c.text ?? '').join('')
    const usage = anthropicUsage(j.usage)
    return { text, provider: this.id, ms: Date.now() - started, ...(usage ? { usage } : {}) }
  }

  /** The API cannot touch files, so it returns them as JSON and we write them, inside the working copy only. */
  async build(req: BuildRequest): Promise<BuildResult> {
    return buildFromChat(this, req)
  }
}
