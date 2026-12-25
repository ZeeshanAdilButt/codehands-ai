import { buildFromChat } from './files.ts'
import { KeyState, probeKey } from './key-state.ts'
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
  keyState = new KeyState()
  constructor(private api: ChatApi, private model: () => string | undefined, private fetch?: typeof globalThis.fetch, private loginModel = model) {}
  sessionModel() { return this.model()?.trim() || this.api.defaultModel }
  /** The new provider reports a refused key under the model everyone else uses, so AI settings hears of it. */
  withModel(id: string) {
    const p = new ChatApiProvider(this.api, () => id, this.fetch, this.loginModel)
    p.keyState = this.keyState
    return p
  }
  get id() { return this.api.id }
  get label() { return this.api.label + ' API key' }

  async check(): Promise<Readiness> {
    const set = await this.configured()
    if (!set.status.ready) return set.status
    const answer = this.keyState.isRefused(set.mark) ? 'refused' : await probeKey(this.fetch ?? fetch, set.status.api!.baseUrl + '/models', set.apiKey ? { authorization: `Bearer ${set.apiKey}` } : {})
    if (answer === 'refused') return { ...set.status, ready: false, refused: true, detail: `The key was refused, replace it here. Then press Test.` }
    if (answer === 'unknown') return { ...set.status, detail: `Could not check the key: ${set.status.api!.baseUrl} did not answer. Press Test to try one call.` }
    return set.status
  }

  /** What is set up, without asking the service. A call is always tried, so a refused key can be proved good again. */
  private async configured(): Promise<{ status: Readiness; apiKey?: string; mark: string }> {
    const { apiKey, source, baseUrl } = await this.api.configuration()
    const model = this.model()?.trim() || this.api.defaultModel
    const { label, keyName } = this.api
    const problem = !apiKey ? `Set ${keyName} or save a key in AI settings.`
      : !baseUrl ? `Set a valid base URL for ${label}.`
      : !model ? `Enter the model ID for ${label} in AI settings.` : undefined
    const status: Readiness = {
      id: this.id, label: this.label, ready: !problem, buildMode: 'returns files',
      detail: problem ?? `Model ${model} at ${baseUrl}. Press Test to verify access.`,
      api: { model, source, baseUrl, keyName },
      // a server on this computer bills nobody
      ...(apiKey && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(baseUrl ?? '') ? { login: { billing: 'api-key' as const, source: source === 'environment' ? keyName : 'Encrypted vault', summary: `${label} may charge for each call.` } } : {}),
    }
    return { status, apiKey, mark: KeyState.mark(apiKey, this.loginModel()?.trim() || this.api.defaultModel, baseUrl) }
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const { status, mark } = await this.configured()
    if (!status.ready) throw new ProviderError(this.id, status.detail)
    const started = Date.now()
    const timeout = AbortSignal.timeout(req.timeoutMs ?? 180_000)
    const signal = req.signal ? AbortSignal.any([timeout, req.signal]) : timeout
    try {
      signal.throwIfAborted()
      const r = await this.api.generate({ model: status.api!.model, system: req.system, prompt: req.prompt }, signal)
      this.keyState.accept(mark)
      const usage = usageOf({ tokensIn: counted(r.tokensIn), tokensOut: counted(r.tokensOut) })
      return { text: r.text, ms: Date.now() - started, provider: this.id, ...(usage ? { usage } : {}) }
    } catch (e) {
      if (/^\S+ (401|403)\b/.test((e as Error).message)) this.keyState.refuse(mark)
      throw new ProviderError(this.id, timeout.aborted ? `${this.api.label} timed out.` : signal.aborted ? 'Request cancelled.' : (e as Error).message)
    }
  }

  build(req: BuildRequest) {
    return buildFromChat(this, req)
  }
}
