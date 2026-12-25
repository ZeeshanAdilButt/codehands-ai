import { chatBaseUrl } from '@ap/control-api'
import type { ConsoleContext } from './context.ts'
import { HttpError } from './errors.ts'

/**
 * AI without a paid account: a model that Ollama runs on this computer, or Google's free Gemini key. Both speak OpenAI's
 * Chat Completions, so each is saved as the compatible API and put on the Models screen at price 0. Nothing is installed here.
 */

const OLLAMA = 'http://127.0.0.1:11434'
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/openai'
const WAIT_MS = 1500

export interface FreeAiView {
  /** False on a server others reach: a model there would not be on the computer of the person who looks. */
  onThisComputer: boolean
  ollama: { running: boolean; models: { name: string; gb: number }[] }
  /** What the compatible API uses now, so the screen can say that a choice here replaces it. */
  now: { kind: 'ollama' | 'gemini' | 'other'; model: string; baseUrl: string } | null
}

const compatible = (c: ConsoleContext) => c.p.chatProviders.find((p) => p.id === 'compatible')!

async function ollamaModels(f: typeof fetch): Promise<FreeAiView['ollama']> {
  try {
    const res = await f(`${OLLAMA}/api/tags`, { redirect: 'error', signal: AbortSignal.timeout(WAIT_MS) })
    if (!res.ok) return { running: false, models: [] }
    const { models } = (await res.json()) as { models?: { name?: unknown; size?: unknown; remote_host?: unknown }[] }
    if (!Array.isArray(models)) return { running: false, models: [] }
    return {
      running: true,
      // Ollama also lists models that run on its own servers and are paid for, and ones that only make search vectors
      models: models.filter((m) => typeof m.name === 'string' && !m.remote_host && !/[:-]cloud$|embed/i.test(m.name))
        .map((m) => ({ name: m.name as string, gb: Math.round(Number(m.size ?? 0) / 1e8) / 10 })),
    }
  } catch {
    return { running: false, models: [] }
  }
}

export async function freeAiView(c: ConsoleContext, f: typeof fetch = fetch): Promise<FreeAiView> {
  const { apiKey, baseUrl } = await compatible(c).configuration()
  const model = c.settings.read().compatibleModel?.trim() || compatible(c).defaultModel
  return {
    onThisComputer: !!c.local,
    ollama: c.local ? await ollamaModels(f) : { running: false, models: [] },
    now: apiKey && baseUrl ? { kind: baseUrl.startsWith(OLLAMA + '/') ? 'ollama' : baseUrl === GEMINI ? 'gemini' : 'other', model, baseUrl } : null,
  }
}

export interface FreeAiChoice { kind: 'ollama' | 'gemini'; model: string; apiKey?: string; /** The owner agreed to replace the compatible API that is saved. */ replace?: boolean }

export async function useFreeAi(c: ConsoleContext, tenant: string, b: FreeAiChoice, f: typeof fetch = fetch): Promise<FreeAiView> {
  const { now, onThisComputer, ollama } = await freeAiView(c, f)
  if (c.env.COMPATIBLE_API_KEY?.trim()) throw new HttpError(409, 'COMPATIBLE_API_KEY is set on this computer and is used first. Remove it before choosing another AI here.')
  if (b.kind === 'ollama') {
    if (!onThisComputer) throw new HttpError(409, 'A model of this computer can be used only when Code Hands AI runs on it.')
    if (!ollama.running) throw new HttpError(409, 'Ollama does not answer. Open Ollama, then try again.')
    if (!ollama.models.some((m) => m.name === b.model)) throw new HttpError(409, `Ollama has no model called ${b.model}. Get it with: ollama pull ${b.model}`)
  } else if (!b.apiKey && now?.kind !== 'gemini') {
    throw new HttpError(400, 'Paste the free key from Google AI Studio.')
  }
  if (now && now.kind !== b.kind && !b.replace) throw new HttpError(409, `This replaces the compatible API you saved, ${now.model} at ${now.baseUrl}.`, { replaces: true })
  // Ollama asks for no key, and the provider sends one only where one is saved
  if (b.kind === 'ollama' || b.apiKey) {
    await c.aiVault.set('compatible', JSON.stringify({ apiKey: b.kind === 'ollama' ? 'ollama' : b.apiKey, baseUrl: chatBaseUrl(b.kind === 'ollama' ? `${OLLAMA}/v1` : GEMINI) }))
  }
  c.settings.update({ compatibleModel: b.model })
  await c.p.services.admin.upsertModel(tenant, { name: b.model, provider: 'compatible', inputPerMTok: 0, outputPerMTok: 0, enabled: true })
  // what was found before is kept for a while, so look again
  await c.providers.readiness(true)
  return freeAiView(c, f)
}
