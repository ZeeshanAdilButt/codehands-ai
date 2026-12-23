import { buildFromChat } from './files.ts'
import { usageOf } from './usage.ts'
import { ProviderError, type AiProvider, type BuildRequest, type ChatApiId, type ChatRequest, type ChatResult, type Readiness } from './types.ts'

interface ChatApi {
  id: ChatApiId
  label: string
  keyName: string
  defaultModel: string
  configuration(): Promise<{ apiKey?: string; baseUrl?: string; source?: string }>
  generate(req: { model: string; system: string; prompt: string }, signal?: AbortSignal): Promise<{ text: string; tokensIn?: number; tokensOut?: number }>
}

/** The request code puts 0 where the API gave no count, and a real call never uses 0 tokens. It gives no cost. */
const counted = (n: number | undefined) => n || undefined

export class ChatApiProvider implements AiProvider {
  constructor(private api: ChatApi, private model: () => string | undefined) {}
  get id() { return this.api.id }
  get label() { return this.api.label + ' API key' }

  async check(): Promise<Readiness> {
    const { apiKey, source, baseUrl } = await this.api.configuration()
    const model = this.model()?.trim() || this.api.defaultModel
    const { label, keyName } = this.api
    const problem = !apiKey ? `Set ${keyName} or save a key in AI settings.`
      : !baseUrl ? `Set a valid base URL for ${label}.`
      : !model ? `Enter the model ID for ${label} in AI settings.` : undefined
    return {
      id: this.id, label: this.label, ready: !problem, buildMode: 'returns files',
      detail: problem ?? `Model ${model} at ${baseUrl}. Press Test to verify access.`,
      api: { model, source, baseUrl, keyName },
      ...(apiKey ? { login: { billing: 'api-key' as const, source: source === 'environment' ? keyName : 'Encrypted vault', summary: `${label} may charge for each call.` } } : {}),
    }
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const status = await this.check()
    if (!status.ready) throw new ProviderError(this.id, status.detail)
    const started = Date.now()
    const timeout = AbortSignal.timeout(req.timeoutMs ?? 180_000)
    const signal = req.signal ? AbortSignal.any([timeout, req.signal]) : timeout
    try {
      signal.throwIfAborted()
      const r = await this.api.generate({ model: status.api!.model, system: req.system, prompt: req.prompt }, signal)
      const usage = usageOf({ tokensIn: counted(r.tokensIn), tokensOut: counted(r.tokensOut) })
      return { text: r.text, ms: Date.now() - started, provider: this.id, ...(usage ? { usage } : {}) }
    } catch (e) {
      throw new ProviderError(this.id, timeout.aborted ? `${this.api.label} timed out.` : signal.aborted ? 'Request cancelled.' : (e as Error).message)
    }
  }

  build(req: BuildRequest) {
    return buildFromChat(this, req)
  }
}
