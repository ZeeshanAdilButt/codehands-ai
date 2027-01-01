import { POST } from './api'
import { at, reindexLeft, type Reindexed } from './knowledge'

/** One call does a limited amount of work. This many calls are enough for the largest collection, and a loop that never ends is worse than a stop. */
const MOST_CALLS = 60

/**
 * Indexes one document or a whole collection again: cuts it from the stored text, then has the lines of context and the
 * vectors made that are missing. The server does a limited amount in one call and says what is left, so this asks again
 * until nothing waits. It stops when a call made nothing or a model could not be asked, because asking again would give
 * the same. The first answer says what was cut, the last one what still waits.
 */
export async function indexAgain(base: string, document: string | undefined, tell: (left: number) => void = () => undefined): Promise<{ first: Reindexed; last: Reindexed }> {
  let first: Reindexed | undefined
  let last!: Reindexed
  for (let call = 0; call < MOST_CALLS; call++) {
    last = await POST<Reindexed>(at(base, '/reindex'), document ? { document } : {})
    first ??= last
    const { left, made } = reindexLeft(last)
    if (!left || !made || last.warnings.length) break
    tell(left)
  }
  return { first: first!, last }
}
