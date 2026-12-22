export { FatalError, InputError, BudgetExceeded, PolicyBlocked, ReplayMiss, LoopExceeded, RetryWithFeedback, RetryLater, isFatal, isRetryLater } from '@ap/core'

export class CompileError extends Error {
  constructor(readonly errors: string[], readonly warnings: string[] = []) {
    super(`workflow does not compile:\n- ${errors.join('\n- ')}`)
  }
}
