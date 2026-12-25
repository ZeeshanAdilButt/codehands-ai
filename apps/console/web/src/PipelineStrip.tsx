/** Where something stands in its workflow, on one line: the steps that ran, the one where it stands now, and what comes next. */
import { Icon, KIND_LABEL, KindIcon } from './ui'
import { labelOf } from './readable-value'
import type { PathStep } from './run-path'

export type { PathStep }

const ANSWER: Record<string, string> = { approved: 'approved', rejected: 'rejected', expired: 'nobody answers' }
const nameOf = (s: PathStep) => (s.label === s.id ? labelOf(s.id) : s.label)
const noteOf = (s: PathStep) =>
  s.note ? s.note
    : s.state === 'now' ? 'You are here'
      : s.state === 'next' ? (s.port ? `If ${ANSWER[s.port] ?? labelOf(s.port).toLowerCase()}` : 'Next')
        : s.state === 'problem' ? (s.times ? `${s.failed} of ${s.times} failed` : 'Failed')
          : [KIND_LABEL[s.kind] ?? 'Step', s.port && labelOf(s.port).toLowerCase(), s.times && `${s.times} times`].filter(Boolean).join(', ')

/**
 * A step that ran opens what it got and gave: `onPick` does it on the page itself, `runId` makes it a link to the run.
 * `picked` is the step that is open. `lit` is a step to point at, such as the one a correction goes to.
 */
export function PipelineStrip<S extends PathStep>({ steps, runId, lit, picked, onPick }: { steps: S[]; runId?: string; lit?: string[]; picked?: string; onPick?: (s: S) => void }) {
  return (
    <ol className="pl" aria-label="Where this stands in the workflow">
      {steps.map((s, i) => {
        const inside = (
          <>
            <span className="pl-icon">{s.state === 'problem' ? <Icon name="alertTriangle" size={14} /> : <KindIcon kind={s.state === 'now' && !s.note ? 'review' : s.kind} size={14} />}</span>
            <span className="pl-text"><span className="pl-name">{nameOf(s)}</span><span className="pl-note">{noteOf(s)}</span></span>
          </>
        )
        const ran = s.state === 'done' || s.state === 'problem'
        const what = `Open ${nameOf(s)}: what it got and what it gave`
        return (
          <li key={`${s.id}:${s.port ?? ''}:${i}`} data-state={s.state} data-lit={lit?.includes(s.id) || undefined} aria-current={s.state === 'now' ? 'step' : undefined}>
            {onPick && (ran || s.state === 'now') ? <button type="button" title={what} aria-pressed={picked === s.id} onClick={() => onPick(s)}>{inside}</button>
              : runId && ran ? <a href={`#/runs/${runId}?box=${encodeURIComponent(s.id)}`} title={what}>{inside}</a>
                : <span className="pl-still">{inside}</span>}
          </li>
        )
      })}
    </ol>
  )
}
