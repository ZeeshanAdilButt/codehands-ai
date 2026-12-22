import { OpenAICompatProvider } from '@ap/adapters'
import type { ModelRequest, Vault } from '@ap/ports'

export const CHAT_APIS = ['deepseek', 'openai', 'compatible'] as const
export type ChatApiId = typeof CHAT_APIS[number]
export interface SavedChatKey { apiKey: string; baseUrl?: string }

const defaults = {
  deepseek: { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' },
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' },
  compatible: { label: 'OpenAI-compatible', baseUrl: '', model: '' },
}

/** An owner can supply a base URL, never a URL containing credentials or query parameters. */
export function chatBaseUrl(value: string): string | undefined {
  try {
    const url = new URL(value)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return
    if (url.username || url.password || url.search || url.hash) return
    return url.href.replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
  } catch {
    return
  }
}

/** The builder and the workflow gateway share the same credentials and request implementation. */
export function chatApis(env: Record<string, string | undefined>, vault: Vault, options: {
  savedChatKey?: (id: ChatApiId) => Promise<SavedChatKey | undefined>
  modelFetch?: typeof fetch
}) {
  return CHAT_APIS.map((id) => {
    const { label, baseUrl, model } = defaults[id]
    const prefix = id.toUpperCase()
    const keyName = prefix + '_API_KEY'
    const configuration = async () => {
      const supplied = (await vault.get(keyName))?.trim()
      const saved = supplied ? undefined : await options.savedChatKey?.(id)
      // Never forward a locally saved key to an environment override, or an environment key to a UI URL.
      const url = saved ? saved.baseUrl || baseUrl : env[prefix + '_BASE_URL'] || baseUrl
      return {
        apiKey: supplied || saved?.apiKey, baseUrl: chatBaseUrl(url),
        source: supplied ? 'environment' : saved ? 'settings' : undefined,
      }
    }
    const supports = (name: string) => id === 'deepseek' ? name.startsWith('deepseek-') : id === 'openai' && /^(gpt|o\d)/.test(name)
    return {
      id, name: id, label, keyName, configuration, supports, defaultModel: env[prefix + '_MODEL']?.trim() || model,
      async generate(req: ModelRequest, signal?: AbortSignal) {
        const config = await configuration()
        if (!config.baseUrl) throw new Error(`Set a valid base URL for ${label}.`)
        // Preserve keyless local OpenAI servers configured by the operator.
        if (!config.apiKey && !(id === 'openai' && env.OPENAI_BASE_URL)) throw new Error(`No ${label} key. Set ${keyName} or save a key in AI settings.`)
        const provider = new OpenAICompatProvider({
          name: id, models: supports, baseUrl: config.baseUrl, apiKey: async () => config.apiKey, fetch: options.modelFetch,
        })
        return provider.generate(req, signal)
      },
    }
  })
}
