import { z } from 'zod'

/** Capabilities a model may declare in the catalog and a request may require. */
export const modelCapabilitySchema = z.enum(['json', 'vision', 'tools', 'long_context'])
export type ModelCapability = z.infer<typeof modelCapabilitySchema>

/**
 * Declarative routing rule evaluated by the gateway before picking a model.
 * All fields present on a rule must match (AND); rules are evaluated in order.
 */
export const modelRouteRuleSchema = z.object({
  when: z.object({
    promptCharsGt: z.number().int().nonnegative().optional(),
    promptCharsLt: z.number().int().positive().optional(),
    hasSchema: z.boolean().optional(),
    customer: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
    attemptGte: z.number().int().min(1).optional(),
  }),
  model: z.string().min(1),
})
export type ModelRouteRule = z.infer<typeof modelRouteRuleSchema>

export const fallbackPolicySchema = z.object({
  strategy: z.literal('fallback'),
  models: z.array(z.string().min(1)).min(1),
})

export const routePolicySchema = z.object({
  strategy: z.literal('route'),
  rules: z.array(modelRouteRuleSchema).default([]),
  default: z.string().min(1),
  fallback: z.array(z.string().min(1)).optional(),
})

export const cascadeTierSchema = z.object({
  model: z.string().min(1),
  maxTries: z.number().int().min(1).default(1),
})

export const cascadePolicySchema = z.object({
  strategy: z.literal('cascade'),
  tiers: z.array(cascadeTierSchema).min(1),
})

export const consensusPolicySchema = z.object({
  strategy: z.literal('consensus'),
  models: z.array(z.string().min(1)).min(2),
  judge: z.string().min(1).optional(),
  mode: z.enum(['majority', 'unanimous']).default('majority'),
})

/** Per-box multi-model policy: fallback chain, rule-based router, attempt cascade, or consensus. */
export const modelPolicySchema = z.discriminatedUnion('strategy', [
  fallbackPolicySchema,
  routePolicySchema,
  cascadePolicySchema,
  consensusPolicySchema,
])
export type ModelPolicy = z.infer<typeof modelPolicySchema>

/** Backward-compatible model setting on any box: a single model name or a ModelPolicy. */
export const modelSpecSchema = z.union([z.string().min(1), modelPolicySchema])
export type ModelSpec = z.infer<typeof modelSpecSchema>

/** The free stand-ins (`fake-fast`, `fake-reader`) that give practice answers. A step that names one names no real model. */
export const isStandInModel = (name: string): boolean => name.startsWith('fake')

/**
 * A program on the owner's own computer that answers in place of a paid API. Only a console on that computer has them;
 * the names are chosen so that no API provider takes one for a model of its own.
 */
export const LOCAL_MODELS = { claude: 'local/claude-code', codex: 'local/codex' } as const
export const isLocalModel = (name: string): boolean => name.startsWith('local/')

/** Normalizes a string model name or ModelPolicy into a ModelPolicy. */
export function resolveModelSpec(spec: ModelSpec): ModelPolicy {
  if (typeof spec === 'string') return { strategy: 'fallback', models: [spec] }
  return spec
}

/** Returns every distinct model name referenced by a ModelSpec. */
export function modelsInSpec(spec: ModelSpec): string[] {
  if (typeof spec === 'string') return [spec]
  if (spec.strategy === 'fallback') return [...new Set(spec.models)]
  if (spec.strategy === 'route') return [...new Set([...spec.rules.map((r) => r.model), spec.default, ...(spec.fallback ?? [])])]
  if (spec.strategy === 'consensus') return [...new Set([...spec.models, ...(spec.judge ? [spec.judge] : [])])]
  return [...new Set(spec.tiers.map((t) => t.model))]
}

/** Converts a ModelSpec into `{ model, policy? }` fields for `ModelRequest`. */
export function modelRequestTarget(spec: ModelSpec): { model: string; policy?: ModelPolicy } {
  if (typeof spec === 'string') return { model: spec }
  return { model: modelsInSpec(spec)[0] ?? 'default', policy: spec }
}
