import type { CheckAnswerValue } from '@ap/core'
import type { Verdict } from './judges.ts'

/** How far people agree with each other, and how far a judge can be trusted. Pure arithmetic, no model and no database. */

export interface Alpha {
  /** 1 is perfect agreement, 0 what chance would give. Null when it cannot be worked out. */
  alpha: number | null
  /** Units that two or more observers gave a value. */
  units: number
}

/**
 * Krippendorff's alpha for names without an order (nominal), for any number of observers and with gaps. Each unit is the
 * list of values it was given. From "Computing Krippendorff's Alpha-Reliability" (2011), part C. A unit with one value
 * says nothing about agreement and is left out. When every value is the same there is nothing chance could have got
 * wrong, so the answer is null and not 1.
 */
export function krippendorffAlpha(units: string[][]): Alpha {
  const pairable = units.filter((u) => u.length > 1)
  const total = new Map<string, number>()
  let n = 0
  let same = 0
  for (const u of pairable) {
    const counts = new Map<string, number>()
    for (const v of u) counts.set(v, (counts.get(v) ?? 0) + 1)
    for (const [v, c] of counts) {
      total.set(v, (total.get(v) ?? 0) + c)
      same += (c * (c - 1)) / (u.length - 1)
    }
    n += u.length
  }
  const chance = [...total.values()].reduce((a, c) => a + c * (c - 1), 0)
  const most = n * (n - 1)
  if (!n || chance === most) return { alpha: null, units: pairable.length }
  return { alpha: ((n - 1) * same - chance) / (most - chance), units: pairable.length }
}

/** The chance of at most `k` hits in `n` tries when each one hits with chance `p`. */
function atMost(k: number, n: number, p: number): number {
  let term = (1 - p) ** n
  let sum = term
  for (let i = 1; i <= k; i++) {
    term *= ((n - i + 1) / i) * (p / (1 - p))
    sum += term
  }
  return sum
}

export interface Trust {
  /** The share of the votes from which the judge can decide alone. Null when the marks do not show that for any share. */
  from: number | null
  /** Marked runs at or above it, and how many of them the judge got wrong. */
  runs: number
  wrong: number
  note: string
}

/**
 * The lowest confidence at which a judge still agreed with people at least `target` of the time. Goes from the strictest
 * level down and stops at the first one the runs do not show it for, with an exact binomial bound at `risk`. It holds for
 * runs like the marked ones only: a measurement, not a promise about other runs.
 */
export function trustThreshold(items: { confidence: number; right: boolean }[], target: number, risk = 0.1): Trust {
  let best: Trust | undefined
  for (const level of [...new Set(items.map((i) => i.confidence))].sort((a, b) => b - a)) {
    const at = items.filter((i) => i.confidence >= level)
    const wrong = at.filter((i) => !i.right).length
    if (target >= 1 || atMost(wrong, at.length, 1 - target) > risk) break
    best = { from: level, runs: at.length, wrong, note: '' }
  }
  const share = `${Math.round(target * 100)}%`
  if (!best) return { from: null, runs: items.length, wrong: items.filter((i) => !i.right).length, note: `not enough marks to show that it agrees with people ${share} of the time at any share of the votes` }
  return { ...best, note: `on runs like the marked ones it agrees with people ${share} of the time or more when at least ${Math.round(best.from! * 100)}% of its votes agree` }
}

export interface QuestionRow {
  id: string
  question: string
  must: boolean
  /** Runs a person passed where this question said no. For a question that must be met, each is good work it failed. */
  noOnPassed: string[]
  /** Runs a person failed where this question said no. */
  noOnFailed: string[]
  /** Those of them that no other question that must be met said no to: without this one they would get through. */
  onlyCatch: string[]
}

/** What each question did on the marked runs. An empty list is no reason to remove a question: its danger may be rare. */
export function questionTable(checks: { id: string; question: string; must: boolean }[], runs: { runId: string; human: Verdict; answers: { id: string; answer: CheckAnswerValue }[] }[]): QuestionRow[] {
  const musts = new Set(checks.filter((c) => c.must).map((c) => c.id))
  const no = runs.map((r) => ({ ...r, no: r.answers.filter((a) => a.answer === 'no').map((a) => a.id) }))
  return checks.map(({ id, question, must }) => {
    const said = no.filter((r) => r.no.includes(id))
    const failed = said.filter((r) => r.human === 'fail')
    const ids = (list: typeof said) => list.map((r) => r.runId)
    return { id, question, must, noOnPassed: ids(said.filter((r) => r.human === 'pass')), noOnFailed: ids(failed), onlyCatch: must ? ids(failed.filter((r) => r.no.filter((x) => musts.has(x)).length === 1)) : [] }
  })
}
