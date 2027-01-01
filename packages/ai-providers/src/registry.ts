import { childEnv } from '@ap/ports'
import { AnthropicApiProvider } from './anthropic.ts'
import { ClaudeCliProvider } from './claude-cli.ts'
import { CodexCliProvider } from './codex-cli.ts'
import { SettingsStore } from './settings.ts'
import { ProviderError, type AiProvider, type ProviderId, type Readiness } from './types.ts'

export interface RegistryOptions {
  settings: SettingsStore
  env?: NodeJS.ProcessEnv
  /** Tests and the scripted walk-through add providers or replace the real ones. */
  extra?: AiProvider[]
  overrides?: Partial<Record<ProviderId, AiProvider>>
  /** Offers these and no others (a browser has no programs to start, and may call few services). Default: all. */
  only?: ProviderId[]
  anthropicBaseUrl?: string
  anthropicFetch?: typeof fetch
  /** The Anthropic key saved by the owner, from wherever it is kept encrypted. */
  savedAnthropicKey?: () => Promise<string | undefined>
  claude?: { command?: string; prefixArgs?: string[]; passEnv?: RegExp[] }
  codex?: { command?: string; prefixArgs?: string[]; passEnv?: RegExp[] }
}

/** The "Ask with" choices behind one interface. Remembers the last pick. */
export class ProviderRegistry {
  private providers: AiProvider[]
  constructor(private o: RegistryOptions) {
    const env = o.env ?? process.env
    const s = o.settings
    const real: Record<string, AiProvider> = {
      anthropic: new AnthropicApiProvider({ apiKey: async () => env.ANTHROPIC_API_KEY || (await o.savedAnthropicKey?.()) || s.read().anthropicApiKey, model: () => s.read().anthropicModel, baseUrl: o.anthropicBaseUrl, fetch: o.anthropicFetch }),
      'claude-cli': new ClaudeCliProvider({
        ...o.claude,
        model: () => s.read().claudeModel,
        allowKey: () => !!s.read().claudeUseEnvKey,
        // by default the CLI must not see the API key, so it bills the owner's Claude subscription instead
        // the program gets its own login and settings names, never the rest of the server's environment
        env: () => {
          const e: NodeJS.ProcessEnv = childEnv(env, [/^ANTHROPIC_/i, /^CLAUDE_/i, ...(o.claude?.passEnv ?? [])])
          // a cloud account's own names, only when the CLI is told to use that account
          if (s.read().claudeUseEnvKey) {
            if (env.CLAUDE_CODE_USE_BEDROCK) Object.assign(e, childEnv(env, [/^AWS_/i]))
            if (env.CLAUDE_CODE_USE_VERTEX) Object.assign(e, childEnv(env, [/^(GOOGLE|GCLOUD|CLOUD_ML|VERTEX)_/i]))
            if (env.CLAUDE_CODE_USE_FOUNDRY) Object.assign(e, childEnv(env, [/^AZURE_/i]))
          }
          if (!s.read().claudeUseEnvKey) {
            delete e.ANTHROPIC_API_KEY
            delete e.ANTHROPIC_AUTH_TOKEN
            // these send the calls to a cloud account and bill that instead of the subscription
            delete e.CLAUDE_CODE_USE_BEDROCK
            delete e.CLAUDE_CODE_USE_VERTEX
            delete e.CLAUDE_CODE_USE_FOUNDRY
          }
          return e
        },
      }),
      'codex-cli': new CodexCliProvider({ ...o.codex, model: () => s.read().codexModel, env: childEnv(env, [/^OPENAI_/i, /^CODEX_/i, ...(o.codex?.passEnv ?? [])]) }),
    }
    for (const provider of o.extra ?? []) real[provider.id] = provider
    for (const [k, v] of Object.entries(o.overrides ?? {})) if (v) real[k] = v
    this.providers = Object.values(real).filter((p) => !o.only || o.only.includes(p.id))
    for (const p of this.providers) if (p.keyState) p.keyState.onChange = () => (this.cache = undefined)
  }

  get(id: ProviderId): AiProvider {
    const p = this.providers.find((x) => x.id === id)
    if (!p) throw new ProviderError(id, `There is no provider called ${id}.`)
    return p
  }

  private cache?: { at: number; value: Promise<Readiness[]> }

  /** Checking the CLIs starts programs, so the answer is kept for 20 seconds unless `fresh` is set. */
  readiness(fresh = false): Promise<Readiness[]> {
    if (!fresh && this.cache && Date.now() - this.cache.at < 20_000) return this.cache.value
    const value = Promise.all(this.providers.map((p) => p.check()))
    this.cache = { at: Date.now(), value }
    value.catch(() => (this.cache = undefined))
    return value
  }

  last(): ProviderId | undefined {
    const l = this.o.settings.read().lastProvider
    return l && this.providers.some((p) => p.id === l) ? l : undefined
  }

  remember(id: ProviderId) {
    this.o.settings.update({ lastProvider: id })
  }

  /** The pick to show first: the last one used if it is still ready, else one on a plan the owner already has, else the first ready one. */
  async defaultPick(fresh = false): Promise<ProviderId | undefined> {
    const r = await this.readiness(fresh)
    const last = this.last()
    if (last && r.find((x) => x.id === last)?.ready) return last
    // a key in the environment must not be spent only because it was found
    return (r.find((x) => x.ready && x.login?.billing === 'subscription') ?? r.find((x) => x.ready))?.id
  }

  /** One small real call, only when the owner presses Test. */
  async test(id: ProviderId): Promise<{ ok: boolean; message: string; ms?: number }> {
    try {
      const r = await this.get(id).chat({ system: 'You are a connection test.', prompt: 'Reply with the single word: ok', timeoutMs: 120_000 })
      return { ok: true, message: `Answered: ${r.text.trim().slice(0, 80)}`, ms: r.ms }
    } catch (e) {
      return { ok: false, message: (e as Error).message }
    }
  }
}
