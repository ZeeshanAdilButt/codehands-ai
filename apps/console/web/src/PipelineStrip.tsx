/** Where something stands in its workflow, on one line: the steps that ran, the one that is asked now, and what each answer leads to. */
import { Icon, KIND_LABEL, KindIcon } from './ui'
import { labelOf } from './readable-value'

/** As `GET /v1/reviews/:id` gives it (`packages/services/src/review-path.ts`). */
export interface PathStep { id: string; label: string; kind: string; state: 'done' | 'problem' | 'now' | 'next'; port?: string; times?: number; failed?: number }

const ANSWER: Record<string, string> = { approved: 'approved', rejected: 'rejected', expired: 'nobody answers' }
const nameOf = (s: PathStep) => (s.label === s.id ? labelOf(s.id) : s.label)
const noteOf = (s: PathStep) =>
  s.state === 'now' ? 'You are here'
    : s.state === 'next' ? (s.port ? `If ${ANSWER[s.port] ?? labelOf(s.port).toLowerCase()}` : 'Next')
      : s.state === 'problem' ? (s.times ? `${s.failed} of ${s.times} failed` : 'Failed')
        : [KIND_LABEL[s.kind] ?? 'Step', s.port && labelOf(s.port).toLowerCase(), s.times && `${s.times} times`].filter(Boolean).join(', ')

/** `runId` makes every step that ran a link to what it got and gave. `lit` is a step to point at, such as the one a correction goes to. */
export function PipelineStrip({ steps, runId, lit }: { steps: PathStep[]; runId?: string; lit?: string[] }) {
  return (
    <ol className="pl" aria-label="Where this stands in the workflow">
      {steps.map((s, i) => {
        const inside = (
          <>
            <span className="pl-icon">{s.state === 'problem' ? <Icon name="alertTriangle" size={14} /> : <KindIcon kind={s.state === 'now' ? 'review' : s.kind} size={14} />}</span>
            <span className="pl-text"><span className="pl-name">{nameOf(s)}</span><span className="pl-note">{noteOf(s)}</span></span>
          </>
        )
        return (
          <li key={`${s.id}:${s.port ?? ''}:${i}`} data-state={s.state} data-lit={lit?.includes(s.id) || undefined} aria-current={s.state === 'now' ? 'step' : undefined}>
            {runId && (s.state === 'done' || s.state === 'problem') ? <a href={`#/runs/${runId}?box=${encodeURIComponent(s.id)}`} title={`Open ${nameOf(s)}: what it got and what it gave`}>{inside}</a> : <span className="pl-still">{inside}</span>}
          </li>
        )
      })}
    </ol>
  )
}
