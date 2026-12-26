/** Errors the harness must not retry: the same try would fail again. */
export class FatalError extends Error {
  readonly fatal = true
  constructor(message: string, readonly code: string = 'fatal') {
    super(message)
  }
}
export class InputError extends FatalError {
  constructor(message: string) {
    super(message, 'input_invalid')
  }
}
export class BudgetExceeded extends FatalError {
  constructor(message: string) {
    super(message, 'budget_exceeded')
  }
}
export class PolicyBlocked extends FatalError {
  constructor(message: string) {
    super(message, 'policy_blocked')
  }
}
export class ReplayMiss extends FatalError {
  constructor(message: string) {
    super(message, 'replay_miss')
  }
}
export class LoopExceeded extends FatalError {
  constructor(message: string) {
    super(message, 'loop_exceeded')
  }
}
/**
 * The input does not fit the model. The same input cannot fit on a second try, so the harness does not make one
 * (`noRetry`); the box's `on_fail` still applies. `refused`: the provider said so, rather than the check before the call.
 */
export class InputTooLarge extends Error {
  readonly noRetry = true
  /** `refused`: the figures are the provider's own, and either may be missing. Otherwise `tokens` is our estimate. */
  constructor(model: string, tokens?: number, limit?: number, refused = false) {
    const n = (v: number) => v.toLocaleString('en-US')
    const most = limit ? `the model takes at most ${n(limit)}` : ''
    const size = !refused
      ? `about ${n(tokens ?? 0)} tokens, and ${most}`
      : tokens && limit
        ? `the provider refused it: ${n(tokens)} tokens, and ${most}`
        : `the provider refused it as longer than the model takes${limit ? ` (at most ${n(limit)} tokens)` : ''}`
    super(`The input is too large for ${model}: ${size}. Shorten the input, or set a larger model as this model's fallback on the Models screen.`)
  }
}

/**
 * The plan behind a model is used up for now. Another try would get the same answer, so neither the gateway nor the
 * harness makes one (`noRetry`); a fallback model or the box's `retry_for` still applies.
 */
export class PlanLimitReached extends Error {
  readonly noRetry = true
  readonly planLimit = true
  constructor(message: string, /** When the provider said it starts again. */ readonly resetsAt?: Date) {
    super(message)
  }
}
export function isPlanLimit(e: unknown): e is PlanLimitReached {
  return !!e && typeof e === 'object' && (e as any).planLimit === true
}

/** A model that cannot be used until a person changes something (a sign-in, a missing program). Not tried again by itself. */
export class ModelNotReady extends Error {
  readonly noRetry = true
}

/**
 * A component throws this to ask the harness for another try. The message goes back to the model as feedback
 * (`ctx.feedback`), so it should name the exact problem: a field, a row, the numbers that do not add up.
 * Lives in core so a component can throw it without importing the runtime.
 */
export class RetryWithFeedback extends Error {
  constructor(message: string, readonly problems: string[] = [message]) {
    super(message)
  }
}

/**
 * The harness throws this when a box with `retry_for` failed its tries and its next round is far off: the run stops
 * this pass and the queue starts it again at `retryAt`, from its last checkpoint. Not fatal and not the box's answer.
 */
export class RetryLater extends Error {
  readonly retryLater = true
  constructor(message: string, readonly retryAt: Date, readonly nodeId: string) {
    super(message)
  }
}
export function isRetryLater(e: unknown): e is RetryLater {
  return !!e && typeof e === 'object' && (e as any).retryLater === true && (e as any).retryAt instanceof Date
}

export function isFatal(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as any).fatal === true
}

/**
 * Errors that mean something to the caller of the control API. Services throw these; the API turns them into
 * 404, 409 and 400. Nothing matches words in a message.
 */
export type PlatformErrorKind = 'not_found' | 'conflict' | 'bad_request'
export class PlatformError extends Error {
  /** `details` lists every problem when there are several (the API sends them as `errors`). */
  constructor(readonly kind: PlatformErrorKind, message: string, readonly details?: string[]) {
    super(message)
  }
}
export class NotFoundError extends PlatformError {
  constructor(message: string) {
    super('not_found', message)
  }
}
/** The request is fine but the current state does not allow it (a score gate, nothing to roll back). */
export class ConflictError extends PlatformError {
  constructor(message: string) {
    super('conflict', message)
  }
}
export class BadRequestError extends PlatformError {
  constructor(message: string, details?: string[]) {
    super('bad_request', message, details)
  }
}

/** What was spent on a model call that then failed: a consensus whose models were paid and did not agree, or whose judge failed. */
export interface Paid {
  costUsd: number
  tokensIn: number
  tokensOut: number
}
const PAID = Symbol('paid')
/** Marks the error of a failed call with what the call cost, so whoever counts money can count it. */
export function withPaid(e: unknown, paid: Paid): Error {
  const err = e instanceof Error ? e : new Error(String(e))
  ;(err as unknown as Record<symbol, Paid>)[PAID] = paid
  return err
}
export function paidOf(e: unknown): Paid | undefined {
  return e && typeof e === 'object' ? (e as Record<symbol, Paid | undefined>)[PAID] : undefined
}
