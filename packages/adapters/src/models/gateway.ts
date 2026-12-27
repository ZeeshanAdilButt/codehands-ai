import { InputTooLarge, estimateTokens, withPaid, isLocalModel, isPlanLimit, isStandInModel, modelFacts, stableHash, untilAborted, type ModelCapability, type ModelPolicy, type ModelRouteRule } from '@ap/core'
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
  /** The largest input it takes, in tokens. Overrides the published figure in `modelFacts`. */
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
 * checks capabilities and input size, guards providers with a circuit breaker, applies timeouts, and fills in cost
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
    /** The last failure that was not about size: when one candidate broke, that is what to report. */
    let failure: unknown

    // In single-model mode, we can still follow global catalog `info.fallback` dynamically.
    const queue = [...candidates]
    while (queue.length > 0) {
      const model = answering(queue.shift()!, req)
      if (!model || tried.includes(model)) continue
      tried.push(model)

      const info = await this.catalog(model, req.meta?.tenantId)
      const skip = this.checkAvailability(model, info, req)
      if (skip) {
        reasons.push(`${model}: ${skip.message}`)
        lastError = skip
        if (!(skip instanceof InputTooLarge)) failure = skip
        if (!req.policy && info?.fallback) queue.push(info.fallback)
        continue
      }

      const provider = this.providerFor(model, info)
      if (!provider) {
        const missing = noProvider(model)
        reasons.push(missing.message)
        lastError = failure = missing
        if (!req.policy && info?.fallback) queue.push(info.fallback)
        continue
      }
      if (req.files?.length && !provider.takesFiles) {
        const blind = cannotReadFiles(model)
        reasons.push(blind.message)
        lastError = failure = blind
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
            if (i >= (this.opts.retries ?? 0) || !isBusy(e)) throw e
            this.recordFailure(model, req.meta?.tenantId)
            if (this.isCircuitOpen(model, req.meta?.tenantId)) throw e
            const wait = (this.opts.backoffMs ?? 500) * 2 ** i
            retried.push(`${model} try ${i + 1}: ${msg} (waited ${wait} ms)`)
            await untilAborted((this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(wait), req.signal)
          }
        }
        this.recordSuccess(model, req.meta?.tenantId)
        return {
          ...res,
          costUsd: costOf(res, info),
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
        if (!(e instanceof InputTooLarge)) failure = e
        const msg = e instanceof Error ? e.message : String(e)
        reasons.push(`${model}: ${msg}`)
        if (isBusy(e)) this.recordFailure(model, req.meta?.tenantId)
        if (!req.policy && info?.fallback) queue.push(info.fallback)
      }
    }

    const error = failure ?? lastError
    throw error instanceof Error ? error : new Error(String(error))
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
      const reasons = settled.map((s) => (s as PromiseRejectedResult).reason)
      if (reasons.every((r) => r instanceof InputTooLarge)) throw reasons[0]
      throw new Error(`consensus failed: all models failed (${errors.join('; ')})`)
    }

    const paid = [...successes]
    const triedModels = [...policy.models]
    let winner: ModelResponse | undefined
    try {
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
          onWait: req.onWait,
        })
        paid.push(judgeRes)
        const idx = Number((judgeRes.json as any)?.winner)
        winner = Number.isInteger(idx) && idx >= 0 && idx < successes.length ? successes[idx] : successes[0]
      } else {
        const groups = new Map<string, { count: number; res: ModelResponse }>()
        for (const r of successes) {
          const key = stableHash(votedOn(r, req.voteOn))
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
    } catch (e) {
      // the models that answered were paid whatever comes of the vote: say what that was, so it is counted
      throw withPaid(e, { costUsd: paid.reduce((a, r) => a + (r.costUsd ?? 0), 0), tokensIn: paid.reduce((a, r) => a + (r.tokensIn ?? 0), 0), tokensOut: paid.reduce((a, r) => a + (r.tokensOut ?? 0), 0) })
    }

    const sum = (of: (r: ModelResponse) => number | undefined) => paid.reduce((a, r) => a + (of(r) ?? 0), 0)
    return {
      ...winner,
      tokensIn: sum((r) => r.tokensIn),
      tokensOut: sum((r) => r.tokensOut),
      costUsd: sum((r) => r.costUsd),
      cachedTokens: sum((r) => r.cachedTokens) || undefined,
      cacheWriteTokens: sum((r) => r.cacheWriteTokens) || undefined,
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

  private async callSingle(named: string, req: ModelRequest): Promise<ModelResponse> {
    const model = answering(named, req)
    const info = await this.catalog(model, req.meta?.tenantId)
    // the request is the box's own, but each model is checked under its own name
    const skip = this.checkAvailability(model, info, req)
    if (skip) throw skip
    const provider = this.providerFor(model, info)
    if (!provider) throw noProvider(model)
    if (req.files?.length && !provider.takesFiles) throw cannotReadFiles(model)
    try {
      const timeoutMs = req.timeoutMs ?? this.opts.timeoutMs ?? 120_000
      const res = await ask(provider, { ...req, model }, timeoutMs)
      this.recordSuccess(model, req.meta?.tenantId)
      return { ...res, costUsd: costOf(res, info) }
    } catch (e) {
      if (!req.signal?.aborted && isBusy(e)) this.recordFailure(model, req.meta?.tenantId)
      throw e
    }
  }

  /** Why this model cannot take this request, before any call is made. */
  private checkAvailability(model: string, info: ModelInfo | undefined, req: ModelRequest): Error | undefined {
    if (info?.enabled === false) return new Error(`model ${model} is switched off`)
    if (req.capabilities?.length && info?.capabilities) {
      const missing: ModelCapability[] = req.capabilities.filter((c) => !info.capabilities!.includes(c))
      if (missing.length) return new Error(`model ${model} lacks capabilities: ${missing.join(', ')}`)
    }
    const limit = info?.contextWindow ?? modelFacts(model).maxInput
    const tokens = limit ? estimateTokens(req) : 0
    if (limit && tokens > limit) return new InputTooLarge(model, tokens, limit)
    if (this.isCircuitOpen(model, req.meta?.tenantId)) return new Error(`model ${model} circuit open`)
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

/** What two answers are compared by in a vote: the fields the step names, or the whole answer. */
function votedOn(r: ModelResponse, fields: string[] | undefined): unknown {
  if (r.json === undefined) return r.text.trim()
  if (!fields?.length || !r.json || typeof r.json !== 'object') return r.json
  return fields.map((f) => (r.json as Record<string, unknown>)[f] ?? null)
}

/** The model that really answers: a stand-in is replaced by the deployment's own choice, never the other way round. */
function answering(model: string, req: ModelRequest): string {
  return req.meta?.runWith && isStandInModel(model) ? req.meta.runWith : model
}

function noProvider(model: string): Error {
  return new Error(isLocalModel(model)
    ? 'This workflow is set to run with Claude Code or Codex on the computer it was made on, and this server cannot use them. Choose another way to run workflows in AI settings and deploy it again.'
    : `no provider for model "${model}"`)
}

function cannotReadFiles(model: string): Error {
  return new Error(`model ${model} cannot read files here. Choose a Claude model for this step, such as claude-haiku-5-5, or Claude Code.`)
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

/** A busy or unreachable provider: worth a wait, and it counts against the circuit breaker. */
function isBusy(e: unknown): boolean {
  // a size is not an error code, though "1,500,000 tokens" has one in it
  if (e instanceof InputTooLarge) return false
  // busy until a set time: waiting half a second changes nothing, so its fallback is next, and the provider remembers it
  if (isPlanLimit(e)) return false
  const msg = e instanceof Error ? e.message : String(e)
  return /\b(429|500|502|503|529)\b|rate[- ]?limit|overloaded|timed out|timeout|temporarily unavailable/i.test(msg)
}

/** The provider's own figure when it gives one; otherwise from the catalog price, with cached input at its price. */
function costOf(res: ModelResponse, info: ModelInfo | undefined): number {
  if (res.billing === 'plan') return 0
  if (res.costUsd || !info) return res.costUsd
  const facts = modelFacts(res.model)
  const read = res.cachedTokens ?? 0
  const written = res.cacheWriteTokens ?? 0
  const input = res.tokensIn - read - written + read * facts.cacheRead + written * facts.cacheWrite
  return (input * info.inputPerMTok + res.tokensOut * info.outputPerMTok) / 1_000_000
}

/**
 * One provider call. Its signal fires when the caller gives up or the time is over, so the request itself ends. A turn is
 * waited for first and is not part of the time; it is given back when the provider is really done, not when we stop waiting.
 */
async function ask(provider: ModelProvider, req: ModelRequest, ms: number): Promise<ModelResponse> {
  const done = provider.turn && (await waitForTurn(provider.turn.bind(provider), req))
  const own = new AbortController()
  const signal = req.signal ? AbortSignal.any([req.signal, own.signal]) : own.signal
  const t = setTimeout(() => own.abort(new Error(`model ${req.model} timed out after ${ms} ms`)), ms)
  const { onWait: _, ...rest } = req
  const answer = provider.generate({ ...rest, signal })
  if (done) answer.then(done, done)
  return untilAborted(answer, signal).finally(() => clearTimeout(t))
}

async function waitForTurn(turn: NonNullable<ModelProvider['turn']>, req: ModelRequest) {
  req.onWait?.(true)
  try {
    return await turn(req.signal)
  } finally {
    req.onWait?.(false)
  }
}
