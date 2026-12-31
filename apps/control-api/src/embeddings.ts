import type { Embedder } from '@ap/documents'
import type { chatApis } from './chat-apis.ts'

/** Embedding models of OpenAI, with their price for a million tokens in USD (January 2027). */
export const OPENAI_EMBEDDINGS = [
  { model: 'text-embedding-3-small', usdPerMTok: 0.02 },
  { model: 'text-embedding-3-large', usdPerMTok: 0.13 },
]

/**
 * Turns text into vectors with the keys and addresses of AI settings. Claude, and the plans of Claude Code and Codex, have no
 * embedding model, so this needs an OpenAI key or a server that speaks its language, such as Ollama on the same computer.
 */
export function embedderFrom(apis: ReturnType<typeof chatApis>, f: typeof fetch = globalThis.fetch): Embedder {
  return {
    async embed(choice, texts, signal) {
      const api = apis.find((a) => a.id === choice.provider)
      const c = await api?.configuration()
      if (!api || !c?.baseUrl) throw new Error(`Set the address of the ${api?.label ?? choice.provider} server in AI settings.`)
      if (!c.apiKey && choice.provider === 'openai') throw new Error('Search by meaning needs an OpenAI key in AI settings.')
      const limit = AbortSignal.timeout(60_000)
      const res = await f(`${c.baseUrl}/embeddings`, {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, limit]) : limit,
        headers: { 'content-type': 'application/json', ...(c.apiKey ? { authorization: `Bearer ${c.apiKey}` } : {}) },
        body: JSON.stringify({ model: choice.model, input: texts }),
      })
      // the body of an error can repeat the key or the text, so only the status is told
      if (!res.ok) throw new Error(`${api.label} answered ${res.status}. ${res.status === 401 || res.status === 403 ? 'Check the key.' : res.status === 429 ? 'Too many requests, or no credit left.' : `Check the name of the embedding model "${choice.model}".`}`)
      const j = (await res.json()) as { data?: { index?: number; embedding?: number[] }[]; usage?: { total_tokens?: number } }
      const vectors: number[][] = []
      for (const [i, d] of (j.data ?? []).entries()) vectors[d.index ?? i] = d.embedding ?? []
      if (vectors.length !== texts.length) throw new Error(`${api.label} did not answer with a vector for each text.`)
      return { vectors, tokens: j.usage?.total_tokens ?? 0 }
    },
  }
}
