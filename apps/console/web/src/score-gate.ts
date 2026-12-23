/** Whether a deployment's test score is good enough to go live without the person saying "anyway". */
export interface Score { ok: number; scored: number }
export interface Gate { ok: boolean; text: string; tone: 'g' | 'w' | 'b' }

const pct = (n: number) => `${Math.round(n * 100)}%`
const cases = (n: number) => `${n} test ${n === 1 ? 'case' : 'cases'}`

/**
 * `mine` is the score of the deployment that would go live, `total` the number of test cases, `bars` the scores of what
 * is live (and canary) now. With nothing to compare to, every case has to pass.
 */
export function scoreGate(mine: Score | null, total: number, bars: (Score & { name: string })[]): Gate {
  if (!mine) return { ok: false, text: 'Not scored. Run the tests first.', tone: 'w' }
  // a case added or changed since the last score has not been checked, so it cannot count as passing
  const unscored = total - mine.scored
  if (unscored > 0) return { ok: false, text: `Passes ${mine.ok} of ${mine.scored} scored cases, and ${unscored} ${unscored === 1 ? 'case is' : 'cases are'} not scored yet. Run the tests again.`, tone: 'w' }
  const plain = `Passes ${mine.ok} of ${cases(mine.scored)}.`
  if (mine.ok === 0) return { ok: false, text: plain, tone: 'b' }
  if (!bars.length) return mine.ok === mine.scored ? { ok: true, text: plain, tone: 'g' } : { ok: false, text: plain, tone: 'b' }
  const a = mine.ok / mine.scored
  const best = [...bars].sort((x, y) => y.ok / y.scored - x.ok / x.scored)[0]
  const v = best.ok / best.scored
  return a >= v - 1e-9
    ? { ok: true, text: `Passes ${pct(a)} of cases; ${bars.map((x) => `${x.name} passes ${pct(x.ok / x.scored)}`).join(', ')}.`, tone: 'g' }
    : { ok: false, text: `Passes ${pct(a)} of cases, below the ${best.name} deployment's ${pct(v)}.`, tone: 'b' }
}
