import { inTag } from '@ap/core'
import type { Verdict } from './judges.ts'

/** Runs a person marked, shown to a judge so that it sees what good means here. Part of a judge version, by run id. */
export interface JudgeExample {
  runId: string
  label: Verdict
  /** What the person wrote about it. */
  reason: string | null
}

export const MOST_EXAMPLES = 10

/**
 * As many good as bad ones, because a judge follows the label it sees most. Marks by hand come before review answers, and
 * the order given (newest first) is kept. Good and bad take turns in the result.
 */
export function pickExamples(marked: { runId: string; label: Verdict; source: 'hand' | 'review'; reason?: string | null }[], n: number): { examples: JudgeExample[]; why?: string } {
  const of = (label: Verdict) => marked.filter((m) => m.label === label).sort((a, b) => Number(a.source === 'review') - Number(b.source === 'review'))
  const [good, bad] = [of('pass'), of('fail')]
  const each = Math.min(Math.floor(n / 2), good.length, bad.length)
  if (!each) return { examples: [], why: n < 2 ? 'ask for at least two examples, one good and one bad' : `examples need marks of both kinds, and there are ${good.length} good and ${bad.length} bad runs to take` }
  return { examples: Array.from({ length: each }, (_, i) => [good[i]!, bad[i]!]).flat().map((m) => ({ runId: m.runId, label: m.label, reason: m.reason?.trim() || null })) }
}

/** Cut to a length, and unable to end the tag it stands in. */
const cut = (s: string, most: number) => inTag(s.length > most ? `${s.slice(0, most)} [cut]` : s)

/** The block in front of the question. Long texts are cut; the judge is told not to quote from here, and code would not find it. */
export function examplesPrompt(examples: (JudgeExample & { text: string; about?: string })[]): string {
  if (!examples.length) return ''
  return [
    'How a person here marked earlier ones. They show what counts as good; they are not what you check now, so do not quote from them:',
    ...examples.flatMap((e) => [
      '<example>', ...(e.about ? [`About: ${cut(e.about, 600)}`] : []), `Text: ${cut(e.text, 1500)}`,
      `The person said: ${e.label === 'pass' ? 'good' : 'bad'}${e.reason ? `, because: ${cut(e.reason, 300)}` : ''}`, '</example>',
    ]), '', '',
  ].join('\n')
}
