/**
 * What the code needs to know about a model before calling it: which request options it takes, how much input it
 * takes and what cached input costs. Taken from each provider's public documentation (docs/api.md, "Model calls",
 * lists the pages). A model that is not listed gets the careful answer. When a list here is out of date, the
 * adapters still recover: they drop an option the provider refuses, and report its "input too long" answer plainly.
 */
export interface ModelFacts {
  /** false: the model refuses `temperature`, so it is not sent. */
  temperature: boolean
  /** false: the model refuses a `tool_choice` that forces a tool. */
  forcedTool: boolean
  /** The answer limit sent when the caller sets none, where the API needs one. Thinking counts toward it. */
  defaultMaxTokens: number
  /** The largest input the model takes, in tokens. Unknown: nothing is checked before the call. */
  maxInput?: number
  /** Price of input read from the provider's cache, as a multiple of the model's input price. */
  cacheRead: number
  /** Price of input written to the cache, the same way. */
  cacheWrite: number
}

const OTHER: ModelFacts = { temperature: true, forcedTool: true, defaultMaxTokens: 4096, cacheRead: 1, cacheWrite: 1 }

// Claude, oldest behaviour first. Each step is the one before it with what changed.
const claude: ModelFacts = { ...OTHER, maxInput: 200_000, cacheRead: 0.1, cacheWrite: 1.25 }
const claude46: ModelFacts = { ...claude, maxInput: 1_000_000 }
const noSampling: ModelFacts = { ...claude46, temperature: false }
const thinks: ModelFacts = { ...noSampling, defaultMaxTokens: 16_000 }
const thinksNoForce: ModelFacts = { ...thinks, forcedTool: false }
const unknownClaude: ModelFacts = { ...OTHER, temperature: false, forcedTool: false, defaultMaxTokens: 16_000, cacheWrite: 1.25 }

/** OpenAI reasoning models (GPT-5 and later, the o series) do not take `temperature`. */
const reasoning = (maxInput: number, cacheRead: number, cacheWrite = 1): ModelFacts => ({ ...OTHER, temperature: false, maxInput, cacheRead, cacheWrite })

const FACTS: Record<string, ModelFacts> = {
  'claude-2': claude,
  'claude-3': claude,
  'claude-haiku-4': claude,
  'claude-sonnet-4': claude,
  'claude-opus-4': claude,
  'claude-sonnet-4-6': claude46,
  'claude-opus-4-6': claude46,
  'claude-opus-4-7': noSampling,
  'claude-opus-4-8': noSampling,
  'claude-haiku-5': thinks,
  'claude-sonnet-5': thinks,
  'claude-opus-5': thinks,
  'claude-fable-5': thinks,
  'claude-mythos-5': thinks,
  'claude-sonnet-5-5': { ...thinksNoForce, cacheRead: 0.05 },
  'claude-sonnet-5-6': { ...thinksNoForce, cacheRead: 0.05 },
  'claude-opus-5-5': { ...thinksNoForce, cacheRead: 0.05 },
  'claude-opus-5-6': { ...thinksNoForce, cacheRead: 0.05 },
  'claude-fable-5-1': { ...thinksNoForce, cacheRead: 0.025 },
  'claude-fable-5-2': { ...thinksNoForce, cacheRead: 0.025 },
  'claude-mythos-5-1': { ...thinksNoForce, cacheRead: 0.025 },
  'claude-mythos-5-2': { ...thinksNoForce, cacheRead: 0.025 },

  'gpt-4o': { ...OTHER, maxInput: 128_000, cacheRead: 0.5 },
  'gpt-4.1': { ...OTHER, maxInput: 1_047_576, cacheRead: 0.25 },
  o3: reasoning(200_000, 0.25),
  'o4-mini': reasoning(200_000, 0.25),
  'gpt-5': reasoning(272_000, 0.1),
  'gpt-5.1': reasoning(400_000, 0.1),
  'gpt-5.2': reasoning(400_000, 0.1),
  'gpt-5.4': reasoning(1_050_000, 0.1),
  'gpt-5.4-mini': reasoning(272_000, 0.1),
  'gpt-5.5': reasoning(1_050_000, 0.1),
  'gpt-5.6': reasoning(922_000, 0.1, 1.25),
  'gpt-6': reasoning(922_000, 0.1, 1.25),
  'gpt-6.1': reasoning(922_000, 0.05, 1.25),
  'gpt-6.2': reasoning(922_000, 0.05, 1.25),
  'gpt-6.3': reasoning(922_000, 0.05, 1.25),

  'deepseek-flash': { ...OTHER, maxInput: 1_000_000, cacheRead: 0.02 },
  'deepseek-v4-pro': { ...OTHER, maxInput: 1_000_000, cacheRead: 1 / 30 },
}

/** The longest listed name that the model is, or is a dated or suffixed version of (`gpt-5` does not cover `gpt-5.7`). */
export function modelFacts(model: string): ModelFacts {
  const parts = model.split('-')
  for (let n = parts.length; n > 0; n--) {
    const found = FACTS[parts.slice(0, n).join('-')]
    // `claude-opus-6` must not be read as `claude-opus`, and no entry is that short
    if (found) return found
  }
  if (model.startsWith('claude')) return unknownClaude
  // a reasoning model newer than the list
  if (/^(gpt-([5-9]|\d\d)|o\d)/.test(model)) return { ...OTHER, temperature: false }
  return OTHER
}

/** A low estimate (four characters to a token), so text that fits is never turned away. */
export function estimateTokens(req: { prompt: string; system?: string; schema?: unknown }): number {
  return Math.ceil((req.prompt.length + (req.system?.length ?? 0) + (req.schema ? JSON.stringify(req.schema).length : 0)) / 4)
}
