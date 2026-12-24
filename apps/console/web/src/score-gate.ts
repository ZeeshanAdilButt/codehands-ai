/** Whether a deployment's test score is good enough to go live without the person saying "anyway". */
export interface Score { ok: number; scored: number }
export interface Gate { ok: boolean; text: string; tone: 'g' | 'w' | 'b' }

const pct = (n: number) => `${Math.round(n * 100)}%`
const cases = (n: number) => `${n} test ${n === 1 ? 'case' : 'cases'}`

/**
 * What one deployment's results say. A case whose recorded run was removed by data retention cannot be checked by anybody,
 * so it is left out of the score and of the cases still to be scored (`total`), and only counted in `purged`.
 */
export function tally(all: { id: string }[], results: Record<string, { score: number; status?: string | null }> | undefined): Score & { total: number; purged: number } {
  const purged = all.filter((c) => results?.[c.id]?.status === 'purged').length
  const scored = all.filter((c) => results?.[c.id] && results[c.id].status !== 'purged')
  return { ok: scored.filter((c) => results![c.id].score >= 0.999).length, scored: scored.length, total: all.length - purged, purged }
}

/**
 * `mine` is the score of the deployment that would go live, `total` the number of test cases that can be checked, `bars`
 * the scores of what is live (and canary) now. With nothing to compare to, every case has to pass.
 */
export function scoreGate(mine: Score | null, total: number, bars: (Score & { name: string })[], purged = 0): Gate {
  if (!mine && purged && !total) return { ok: false, text: `No test case can be checked: the recorded runs of all ${purged} were removed by data retention. Save a recent correct run as a test case.`, tone: 'w' }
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
