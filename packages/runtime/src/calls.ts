import { paidOf, stableHash, untilAborted, type CallRecord } from '@ap/core'
import { hasRedaction } from '@ap/ports'
import type { BudgetLimits, EventSink, HumanAnswer, ResolvedPrompt, WaitOutcome } from '@ap/ports'
import { BudgetExceeded, ReplayMiss } from './errors.ts'

/** What a finished run recorded, indexed for replay. */
export interface ReplaySource {
  /** null: there is no recorded run (a test case written by hand or imported), so nothing below is filled */
  runId: string | null
  recordedEmail?: { nodeId: string; output: unknown }
  /** node id -> recorded outside calls, in order */
  calls: Map<string, (CallRecord & { used?: boolean })[]>
  /** `${nodeId}|${promptKey}` -> the prompt as it was resolved */
  prompts: Map<string, ResolvedPrompt>
  /** `${nodeId}|${visit}` -> the person's answer */
  reviews: Map<string, HumanAnswer>
  /** `${nodeId}|${visit}` -> how the wait of that box ended */
  waits: Map<string, WaitOutcome>
  /** `${nodeId}|${visit}` -> the run of another workflow that box started */
  started: Map<string, string>
}

export interface ReplayPlan {
  source: ReplaySource
  /** Replace the text of these prompt keys (the "what if this prompt said...?" case). */
  promptTexts?: Record<string, string>
  /** Resolve prompts from the bundle's tuning instead of the recorded ones (used to score a bundle). */
  useBundlePrompts?: boolean
  /** A model call that was not recorded (its prompt changed) may go to the model. Never anything else. */
  allowLiveModel: boolean
}

export function buildReplaySource(runId: string | null, events: { type: string; nodeId?: string; data: any }[]): ReplaySource {
  const src: ReplaySource = { runId, calls: new Map(), prompts: new Map(), reviews: new Map(), waits: new Map(), started: new Map() }
  for (const e of events) {
    if (e.type.startsWith('call.') && e.nodeId && !e.data.error) {
      const list = src.calls.get(e.nodeId) ?? []
      list.push({ ...(e.data as CallRecord) })
      src.calls.set(e.nodeId, list)
    }
    if (e.type === 'node.finished' && e.nodeId) {
      for (const p of (e.data.prompts ?? []) as ResolvedPrompt[]) src.prompts.set(`${e.nodeId}|${p.key}`, p)
    }
    if (e.type === 'review.answered' && e.nodeId) src.reviews.set(`${e.nodeId}|${e.data.visit}`, e.data.answer as HumanAnswer)
    if (e.type === 'review.expired' && e.nodeId) src.reviews.set(`${e.nodeId}|${e.data.visit}`, { decision: 'expired' })
    if (e.type === 'workflow.started' && e.nodeId) src.started.set(`${e.nodeId}|${e.data.visit}`, e.data.runId)
    if (e.type === 'wait.ended' && e.nodeId) src.waits.set(`${e.nodeId}|${e.data.visit}`, { state: e.data.state, until: e.data.until, result: e.data.result })
  }
  return src
}

const withoutKey = (input: unknown) => ({ ...(input as Record<string, unknown>), idempotencyKey: undefined })

export interface RunLeft { costUsd?: number; tokens?: number }

/** Per-run totals checked against the budget after every outside call and box. */
export class RunTracker {
  costUsd = 0
  tokens = 0
  steps = 0
  /** Spent by runs this one waited for: it counts for the limits, and is shown on their own pages. */
  below = { costUsd: 0, tokens: 0 }
  readonly startedAt = Date.now()
  /** Saves the totals on the run. Called after each addition, so a worker that is killed leaves what it spent, not what it had at the start of the pass. */
  persist?: () => Promise<void>
  constructor(
    readonly limits: BudgetLimits,
    private sink: EventSink,
    private ids: { tenantId: string; runId: string },
  ) {}

  async add(u: { costUsd?: number; tokens?: number; steps?: number }, nodeId?: string): Promise<void> {
    this.costUsd += u.costUsd ?? 0
    this.tokens += u.tokens ?? 0
    this.steps += u.steps ?? 0
    // before the check: the call that went over the limit was paid for, and the run shows it
    await this.persist?.().catch(() => {})
    await this.check(nodeId)
  }

  /** What is left of the limits: a run that this one waits for may not spend more. */
  left(): RunLeft {
    const { maxCostUsd, maxTokens } = this.limits
    return {
      ...(maxCostUsd === undefined ? {} : { costUsd: Math.max(0, maxCostUsd - this.costUsd - this.below.costUsd) }),
      ...(maxTokens === undefined ? {} : { tokens: Math.max(0, maxTokens - this.tokens - this.below.tokens) }),
    }
  }

  async check(nodeId?: string): Promise<void> {
    const l = this.limits
    const secs = (Date.now() - this.startedAt) / 1000
    const cost = this.costUsd + this.below.costUsd
    const tokens = this.tokens + this.below.tokens
    let why: string | undefined
    if (l.maxCostUsd !== undefined && cost > l.maxCostUsd) why = `cost ${cost.toFixed(4)} USD is over the run limit of ${l.maxCostUsd}`
    else if (l.maxTokens !== undefined && tokens > l.maxTokens) why = `${tokens} tokens is over the run limit of ${l.maxTokens}`
    else if (l.maxSteps !== undefined && this.steps > l.maxSteps) why = `${this.steps} steps is over the run limit of ${l.maxSteps}`
    else if (l.maxSeconds !== undefined && secs > l.maxSeconds) why = `${Math.round(secs)} s is over the run limit of ${l.maxSeconds}`
    if (why) {
      await this.sink.write({ ...this.ids, type: 'budget.exceeded', nodeId, data: { scope: 'run', reason: why } })
      throw new BudgetExceeded(why)
    }
  }
}

/** Does every outside call for one run: records it, or answers it from the record during replay. */
export class CallBroker {
  /** Calls still being made, with the signal of the box try that made them. */
  private open = new Set<{ signal: AbortSignal; done: Promise<unknown> }>()
  constructor(
    /** `signal` is the pass's: once it fires, the run is someone else's and nothing is written. */
    private o: { sink: EventSink; tenantId: string; runId: string; tracker: RunTracker; replay?: ReplayPlan; signal?: AbortSignal },
  ) {}

  get replaying(): boolean {
    return !!this.o.replay
  }

  call<T>(
    nodeId: string,
    kind: CallRecord['kind'],
    name: string,
    input: unknown,
    live: () => Promise<{ output: T; costUsd?: number; tokensIn?: number; tokensOut?: number }>,
    opts: { attempt?: number; visit?: number; noop?: () => T; signal?: AbortSignal } = {},
  ): Promise<T> {
    const done = this.make(nodeId, kind, name, input, live, opts)
    if (opts.signal) {
      const entry = { signal: opts.signal, done }
      this.open.add(entry)
      done.finally(() => this.open.delete(entry)).catch(() => {})
    }
    return done
  }

  /** After a try was stopped: waits until what it had in flight has been written down as stopped. */
  async settle(signal: AbortSignal): Promise<void> {
    await Promise.allSettled([...this.open].filter((e) => e.signal === signal).map((e) => e.done))
  }

  private async make<T>(
    nodeId: string,
    kind: CallRecord['kind'],
    name: string,
    input: unknown,
    live: () => Promise<{ output: T; costUsd?: number; tokensIn?: number; tokensOut?: number }>,
    opts: { attempt?: number; visit?: number; noop?: () => T; signal?: AbortSignal },
  ): Promise<T> {
    // nothing starts after the try is over
    opts.signal?.throwIfAborted()
    const inputHash = stableHash({ name, input })
    const ids = { tenantId: this.o.tenantId, runId: this.o.runId }
    const replay = this.o.replay
    if (replay) {
      const list = replay.source.calls.get(nodeId) ?? []
      const free = list.filter((r) => !r.used && r.kind === kind && r.name === name)
      // an HTTP call's idempotency key is made from the run id, so it is left out of what is matched, on both sides
      const rec = free.find((r) => r.inputHash === inputHash) ?? (kind === 'http' ? free.find((r) => !!r.input && stableHash(withoutKey(r.input)) === stableHash(withoutKey(input))) : undefined)
      if (hasRedaction(input) || (rec && hasRedaction(rec.output))) {
        throw new ReplayMiss('Cannot replay a call that needs redacted historical data.')
      }
      if (rec) {
        rec.used = true
        await this.o.sink.write({ ...ids, type: `call.${kind}` as any, nodeId, data: { ...rec, used: undefined, replayed: true, costUsd: 0, attempt: opts.attempt, visit: opts.visit } })
        return rec.output as T
      }
      if (opts.noop) {
        const output = opts.noop()
        await this.o.sink.write({ ...ids, type: `call.${kind}` as any, nodeId, data: { kind, name, inputHash, input, output, ms: 0, noop: true, replayed: false, attempt: opts.attempt, visit: opts.visit } })
        return output
      }
      if (!(kind === 'model' && replay.allowLiveModel)) {
        // noted in the log as well as thrown: a box may catch the error and carry on, and the score must still not pass
        if (replay.source.runId === null) await this.o.sink.write({ ...ids, type: 'replay.unanswered', nodeId, data: { kind, name, visit: opts.visit } })
        throw new ReplayMiss(`replay: box "${nodeId}" made a ${kind} call "${name}" that is not in the recording, and replay never calls outside systems`)
      }
    }
    const t0 = Date.now()
    try {
      const running = live()
      // money spent on an answer that arrives too late is still spent: count it, record nothing
      running.then((late) => {
        if (!opts.signal?.aborted) return
        this.o.tracker.costUsd += late.costUsd ?? 0
        this.o.tracker.tokens += (late.tokensIn ?? 0) + (late.tokensOut ?? 0)
      }, () => {})
      const r = await untilAborted(running, opts.signal)
      const ms = Date.now() - t0
      await this.o.sink.write({
        ...ids,
        type: `call.${kind}` as any,
        nodeId,
        data: { kind, name, inputHash, input, output: r.output, ms, costUsd: r.costUsd ?? 0, tokensIn: r.tokensIn ?? 0, tokensOut: r.tokensOut ?? 0, attempt: opts.attempt, visit: opts.visit, replayed: false },
      })
      await this.o.tracker.add({ costUsd: r.costUsd, tokens: (r.tokensIn ?? 0) + (r.tokensOut ?? 0) }, nodeId)
      return r.output
    } catch (e) {
      if (e instanceof BudgetExceeded) throw e
      this.o.signal?.throwIfAborted()
      const why = opts.signal?.aborted ? `stopped: ${(opts.signal.reason as Error).message}` : String((e as Error).message)
      // a call that failed after some of it was paid for (models that answered and did not agree) still cost that
      const paid = paidOf(e)
      await this.o.sink.write({
        ...ids,
        type: `call.${kind}` as any,
        nodeId,
        data: { kind, name, inputHash, input, output: null, ms: Date.now() - t0, error: why, attempt: opts.attempt, visit: opts.visit, ...(paid ? { costUsd: paid.costUsd, tokensIn: paid.tokensIn, tokensOut: paid.tokensOut } : {}) },
      })
      if (paid) await this.o.tracker.add({ costUsd: paid.costUsd, tokens: paid.tokensIn + paid.tokensOut }, nodeId)
      throw e
    }
  }
}
