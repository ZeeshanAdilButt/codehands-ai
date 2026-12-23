/** What one call used, as the provider itself reported it. A figure it did not report is left out: never a guess. */
export interface Usage {
  tokensIn?: number
  tokensOut?: number
  costUsd?: number
}

const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)

/** Keeps the figures that are real numbers. Undefined when there is none. */
export function usageOf(o: { tokensIn?: unknown; tokensOut?: unknown; costUsd?: unknown } | undefined): Usage | undefined {
  const out: Usage = {}
  for (const k of ['tokensIn', 'tokensOut', 'costUsd'] as const) {
    const n = count(o?.[k])
    if (n !== undefined) out[k] = n
  }
  return Object.keys(out).length ? out : undefined
}

/** The `usage` of the Anthropic API and of Claude Code. They count cached input apart, so it is added back. */
export function anthropicUsage(usage: any, costUsd?: unknown): Usage | undefined {
  const input = count(usage?.input_tokens)
  const tokensIn = input === undefined ? undefined : input + (count(usage.cache_creation_input_tokens) ?? 0) + (count(usage.cache_read_input_tokens) ?? 0)
  return usageOf({ tokensIn, tokensOut: usage?.output_tokens, costUsd })
}
