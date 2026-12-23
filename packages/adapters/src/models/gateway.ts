import { stableHash, untilAborted, type ModelCapability, type ModelPolicy, type ModelRouteRule } from '@ap/core'
import type { Model, ModelProvider, ModelRequest, ModelResponse } from '@ap/ports'

export interface ModelInfo {
  provider?: string
  inputPerMTok: number
  outputPerMTok: number
  enabled?: boolean
  /** Used when this model fails or times out (in single-model mode). */
  fallback?: string
  /** Optional declared capabilities (e.g. 'json', 'vision', 'tools', 'long_context'). */
  capabilities?: ModelCapability[]
  contextWindow?: number
}

export interface ModelGatewayOptions {
  timeoutMs?: number
  /** Consecutive transient/429 failures before opening a model's circuit breaker. Default: 3. */
  failureThreshold?: number
  /** Milliseconds to keep a model's circuit open before allowing a probe call. Default: 30_000. */
  cooldownMs?: number
  /** Clock function for deterministic circuit-breaker testing. */
  now?: () => number
  /**
   * Retries of the same model on a busy-provider error (429, 5xx, overloaded, timeout) before its fallback is tried.
   * Default 0. Other errors are never retried here: the box's own retry with feedback handles a wrong answer.
   */
  retries?: number
  /** First wait before a retry, doubled each time (exponential backoff). Default 500 ms. */
  backoffMs?: number
  /** Replaces the wait (tests). */
  sleep?: (ms: number) => Promise<void>
}

interface BreakerState {
  failures: number
  openUntil: number
}

/**
 * One Model port for every model call: resolves per-box ModelPolicy (fallback, route, cascade),
 * checks capabilities, guards providers with a circuit breaker, applies timeouts, and fills in cost
 * and routing metadata. The harness recorder wraps this, so every call is stored.
 */
export class ModelGateway implements Model {
  private breakers = new Map<string, BreakerState>()

  constructor(
    private providers: ModelProvider[],
    private catalog: (model: string, tenantId?: string) => Promise<ModelInfo | undefined> = async () => undefined,
    private opts: ModelGatewayOptions = {},
  ) {}

  async generate(req: ModelRequest): Promise<ModelResponse> {
    if (req.policy?.strategy === 'consensus') {
      return this.generateConsensus(req, req.policy)
    }
    const t0 = Date.now()
    const strategy = req.policy?.strategy ?? 'single'
    const candidates = req.policy ? resolveCandidates(req.policy, req) : [req.model]
    const tried: string[] = []
    const reasons: string[] = []
    let lastError: unknown

    // In single-model mode, we can still follow global catalog `info.fallback` dynamically.
    const queue = [...candidates]
    while (queue.length > 0) {
      const model = queue.shift()!
      if (!model || tried.includes(model)) continue
      tried.push(model)

      const info = await this.catalog(model, req.meta?.tenantId)
      const skipReason = this.checkAvailability(model, info, req.capabilities, req.meta?.tenantId)
      if (skipReason) {
        reasons.push(`${model}: ${skipReason}`)
        lastError = new Error(skipReason)
        if (!req.policy && info?.fallback) queue.push(info.fallback)
        continue
      }

      const provider = this.providerFor(model, info)
      if (!provider) {
        const msg = `no provider for model "${model}"`
        reasons.push(msg)
        lastError = new Error(msg)
        if (!req.policy && info?.fallback) queue.push(info.fallback)
        continue
      }

      try {
        const timeoutMs = req.timeoutMs ?? this.opts.timeoutMs ?? 120_000
        const retried: string[] = []
        let res: ModelResponse
        for (let i = 0; ; i++) {
          try {
            res = await ask(provider, { ...req, model, temperature: req.temperature ?? 0, meta: { ...req.meta, providerTry: i + 1 } }, timeoutMs)
            break
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e)
            // the caller stopped waiting: that says nothing about the model
            req.signal?.throwIfAborted()
            // only a busy provider is worth waiting for; the breaker still counts every such failure
            if (i >= (this.opts.retries ?? 0) || !isTransientError(msg)) throw e
            this.recordFailure(model, req.meta?.tenantId)
            if (this.isCircuitOpen(model, req.meta?.tenantId)) throw e
            const wait = (this.opts.backoffMs ?? 500) * 2 ** i
            retried.push(`${model} try ${i + 1}: ${msg} (waited ${wait} ms)`)
            await untilAborted((this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(wait), req.signal)
          }
        }
        this.recordSuccess(model, req.meta?.tenantId)
        const cost = res.costUsd || (info ? (res.tokensIn * info.inputPerMTok + res.tokensOut * info.outputPerMTok) / 1_000_000 : 0)
        return {
          ...res,
          costUsd: cost,
          requestedModel: req.model,
          strategy,
          triedModels: tried,
          ...(reasons.length ? { fallbackReason: reasons.join('; ') } : {}),
          ...(retried.length ? { providerRetries: retried } : {}),
          latencyMs: Date.now() - t0,
        }
      } catch (e) {
        req.signal?.throwIfAborted()
        lastError = e
        const msg = e instanceof Error ? e.message : String(e)
        reasons.push(`${model}: ${msg}`)
        if (isTransientError(msg)) this.recordFailure(model, req.meta?.tenantId)
        if (!req.policy && info?.fallback) queue.push(info.fallback)
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  private async generateConsensus(req: ModelRequest, policy: Extract<ModelPolicy, { strategy: 'consensus' }>): Promise<ModelResponse> {
    const t0 = Date.now()
    const settled = await Promise.allSettled(
      policy.models.map((m) => this.callSingle(m, req)),
    )
    req.signal?.throwIfAborted()
    const successes: ModelResponse[] = []
    const errors: string[] = []
    for (let i = 0; i < settled.length; i++) {
      const s = settled[i]
      if (s.status === 'fulfilled') successes.push(s.value)
      else errors.push(`${policy.models[i]}: ${s.reason instanceof Error ? s.reason.message : String(s.reason)}`)
    }
    if (successes.length === 0) {
      throw new Error(`consensus failed: all models failed (${errors.join('; ')})`)
    }

    let tokensIn = successes.reduce((a, r) => a + r.tokensIn, 0)
    let tokensOut = successes.reduce((a, r) => a + r.tokensOut, 0)
    let costUsd = successes.reduce((a, r) => a + r.costUsd, 0)
    const triedModels = [...policy.models]

    let winner: ModelResponse | undefined
    if (policy.judge) {
      triedModels.push(policy.judge)
      const candidatesText = successes.map((s, i) => `Candidate ${i} (${s.model}):\n${s.text}`).join('\n\n')
      const judgeRes = await this.callSingle(policy.judge, {
        model: policy.judge,
        prompt: `Original prompt:\n${req.prompt}\n\n${candidatesText}\n\nPick the best candidate index (0 to ${successes.length - 1}). Answer JSON: {"winner": <number>}`,
        schema: { type: 'object', properties: { winner: { type: 'integer' } }, required: ['winner'] },
        meta: req.meta,
        timeoutMs: req.timeoutMs,
        signal: req.signal,
      })
      tokensIn += judgeRes.tokensIn
      tokensOut += judgeRes.tokensOut
      costUsd += judgeRes.costUsd
      const idx = Number((judgeRes.json as any)?.winner)
      winner = Number.isInteger(idx) && idx >= 0 && idx < successes.length ? successes[idx] : successes[0]
    } else {
      const groups = new Map<string, { count: number; res: ModelResponse }>()
      for (const r of successes) {
        const key = stableHash(r.json !== undefined ? r.json : r.text.trim())
        const g = groups.get(key)
        if (g) g.count++
        else groups.set(key, { count: 1, res: r })
      }
      const ranked = [...groups.values()].sort((a, b) => b.count - a.count)
      const top = ranked[0]
      if (policy.mode === 'unanimous') {
        if (successes.length < policy.models.length || ranked.length !== 1) {
          throw new Error(`consensus failed (unanimous): models disagreed (${successes.length}/${policy.models.length} succeeded, ${ranked.length} distinct answers)`)
        }
        winner = top.res
      } else {
        if (top.count <= successes.length / 2) {
          throw new Error(`consensus failed (majority): no majority (${top.count}/${successes.length})`)
        }
        winner = top.res
      }
    }

    return {
      ...winner,
      tokensIn,
      tokensOut,
      costUsd,
      requestedModel: req.model,
      strategy: 'consensus',
      triedModels,
      ...(errors.length ? { fallbackReason: errors.join('; ') } : {}),
      latencyMs: Date.now() - t0,
    }
  }

  // A catalog entry pins the destination even when two APIs offer the same model ID.
  private providerFor(model: string, info?: ModelInfo) {
    return this.providers.find((p) => info?.provider ? p.name === info.provider : p.supports(model))
  }

  private async callSingle(model: string, req: ModelRequest): Promise<ModelResponse> {
    const info = await this.catalog(model, req.meta?.tenantId)
    const skipReason = this.checkAvailability(model, info, req.capabilities, req.meta?.tenantId)
    if (skipReason) throw new Error(skipReason)
    const provider = this.providerFor(model, info)
    if (!provider) throw new Error(`no provider for model "${model}"`)
    try {
      const timeoutMs = req.timeoutMs ?? this.opts.timeoutMs ?? 120_000
      const res = await ask(provider, { ...req, model }, timeoutMs)
      this.recordSuccess(model, req.meta?.tenantId)
      const cost = res.costUsd || (info ? (res.tokensIn * info.inputPerMTok + res.tokensOut * info.outputPerMTok) / 1_000_000 : 0)
      return { ...res, costUsd: cost }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (!req.signal?.aborted && isTransientError(msg)) this.recordFailure(model, req.meta?.tenantId)
      throw e
    }
  }

  private checkAvailability(model: string, info: ModelInfo | undefined, required?: ModelCapability[], tenantId?: string): string | undefined {
    if (info?.enabled === false) return `model ${model} is switched off`
    if (required?.length && info?.capabilities) {
      const missing = required.filter((c) => !info.capabilities!.includes(c))
      if (missing.length) return `model ${model} lacks capabilities: ${missing.join(', ')}`
    }
    if (this.isCircuitOpen(model, tenantId)) return `model ${model} circuit open`
    return undefined
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now()
  }

  private breakerKey(model: string, tenantId?: string): string {
    return `${tenantId ?? 'global'}:${model}`
  }

  private isCircuitOpen(model: string, tenantId?: string): boolean {
    const st = this.breakers.get(this.breakerKey(model, tenantId))
    return !!st && st.openUntil > this.now()
  }

  private recordSuccess(model: string, tenantId?: string): void {
    this.breakers.delete(this.breakerKey(model, tenantId))
  }

  private recordFailure(model: string, tenantId?: string): void {
    const threshold = this.opts.failureThreshold ?? 3
    const cooldownMs = this.opts.cooldownMs ?? 30_000
    const key = this.breakerKey(model, tenantId)
    const prev = this.breakers.get(key)
    const failures = (prev?.failures ?? 0) + 1
    this.breakers.set(key, {
      failures,
      openUntil: failures >= threshold ? this.now() + cooldownMs : 0,
    })
  }
}

function resolveCandidates(policy: Exclude<ModelPolicy, { strategy: 'consensus' }>, req: ModelRequest): string[] {
  if (policy.strategy === 'fallback') return policy.models
  if (policy.strategy === 'route') {
    const matched = policy.rules.find((r) => matchesRule(r, req))
    return [matched?.model ?? policy.default, ...(policy.fallback ?? [])]
  }
  // cascade: pick tier by attempt (1-based), then allow fallback to subsequent tiers on provider failure
  const attempt = Math.max(1, req.meta?.attempt ?? 1)
  let remaining = attempt
  let startIdx = policy.tiers.length - 1
  for (let i = 0; i < policy.tiers.length; i++) {
    const maxTries = policy.tiers[i].maxTries ?? 1
    if (remaining <= maxTries) {
      startIdx = i
      break
    }
    remaining -= maxTries
  }
  return policy.tiers.slice(startIdx).map((t) => t.model)
}

function matchesRule(rule: ModelRouteRule, req: ModelRequest): boolean {
  const w = rule.when
  const chars = req.prompt.length + (req.system?.length ?? 0)
  if (w.promptCharsGt !== undefined && !(chars > w.promptCharsGt)) return false
  if (w.promptCharsLt !== undefined && !(chars < w.promptCharsLt)) return false
  if (w.hasSchema !== undefined && Boolean(req.schema) !== w.hasSchema) return false
  if (w.customer !== undefined) {
    const list = Array.isArray(w.customer) ? w.customer : [w.customer]
    if (!req.meta?.customer || !list.includes(req.meta.customer)) return false
  }
  if (w.attemptGte !== undefined && (req.meta?.attempt ?? 1) < w.attemptGte) return false
  return true
}

function isTransientError(msg: string): boolean {
  return /\b(429|500|502|503|529)\b|rate[- ]?limit|overloaded|timed out|timeout|temporarily unavailable/i.test(msg)
}

/** One provider call. Its signal fires when the caller gives up or the time is over, so the request itself ends. */
function ask(provider: ModelProvider, req: ModelRequest, ms: number): Promise<ModelResponse> {
  const own = new AbortController()
  const signal = req.signal ? AbortSignal.any([req.signal, own.signal]) : own.signal
  const t = setTimeout(() => own.abort(new Error(`model ${req.model} timed out after ${ms} ms`)), ms)
  return untilAborted(provider.generate({ ...req, signal }), signal).finally(() => clearTimeout(t))
}
