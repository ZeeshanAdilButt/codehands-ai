import { useMemo } from 'react'
import { useGet } from '../api'
import { Field, Icon, Select } from '../ui'
import { ErrorState, Skeleton, ago, short } from '../operate-ui'
import { piecesOf } from '../review-fields'
import { answerLook, asRead, atPlace, claimLook, isClaim, placeWords, quoteSpot, type Calibration, type Graded, type Judged, type Look, type Version } from '../judge-words'
import '../judges.css'

/** What the views of one judge share: its data, the choice of a run, the text that is read and the answers about it. */

export interface JudgeRow extends Judged { id: string; workflow: string; nodeId: string; name: string; kind: Version['kind']; model: string; active: boolean; latest?: Calibration | null }
export interface Judge extends JudgeRow { versions: Version[] }
export interface ListedRun { id: string; about: string | null; createdAt: string; customer: string | null }
export interface StepBox { box: { input: unknown; output: unknown } }

export const judgeHref = (id: string, tab?: string, more: Record<string, string> = {}) => {
  const q = new URLSearchParams({ ...(tab ? { tab } : {}), ...more }).toString()
  return `#/judges/${encodeURIComponent(id)}${q ? `?${q}` : ''}`
}

/** Finished live runs in which the step of this judge did its work, newest first: the only ones it can read. */
export function useJudgeRuns(j: { workflow: string; nodeId: string } | undefined) {
  const wf = j && encodeURIComponent(j.workflow)
  const list = useGet<{ items: ListedRun[] }>(j ? `/v1/run-list?workflow=${wf}&status=finished&mode=live&limit=100` : null)
  const steps = useGet<{ runId: string; status: string }[]>(j ? `/v1/workflows/${wf}/boxes/${encodeURIComponent(j.nodeId)}/runs?limit=200` : null)
  const runs = useMemo(() => {
    if (!list.data || !steps.data) return undefined
    const ok = new Set(steps.data.filter((s) => s.status === 'ok').map((s) => s.runId))
    return list.data.items.filter((r) => ok.has(r.id))
  }, [list.data, steps.data])
  return { runs, error: list.error ?? steps.error, reload: () => { list.reload(); steps.reload() } }
}
/** What a run is about, for a line that has its date or its state elsewhere. */
export const runTitle = (runs: ListedRun[] | undefined, id: string) => runs?.find((r) => r.id === id)?.about ?? `Run ${short(id)}`
export const runName = (r: ListedRun) => [r.about ?? `Run ${short(r.id)}`, r.customer, ago(r.createdAt)].filter(Boolean).join(', ')

/** A run that is not among the recent ones, such as one a link names, stays in the list. */
export function RunSelect({ label, runs, value, onChange, none = 'Pick a run' }: { label: string; runs: ListedRun[]; value: string; onChange: (id: string) => void; none?: string }) {
  return (
    <Field label={label}>
      <Select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{none}</option>
        {value && !runs.some((r) => r.id === value) && <option value={value}>Run {short(value)}</option>}
        {runs.map((r) => <option key={r.id} value={r.id}>{runName(r)}</option>)}
      </Select>
    </Field>
  )
}

/** What one step of a run was given and made. Mount it with the run as key: it keeps the last answer. */
export const useStepBox = (run: string, node: string) => useGet<StepBox>(run ? `/v1/runs/${run}/steps/${encodeURIComponent(node)}?visit=1` : null)

/** The text a version reads in a run, with the words its answers rest on. */
export function ReadText({ box, v, graded, title }: { box: StepBox['box']; v: Version; graded?: Graded; title?: string }) {
  const value = atPlace(box, v.settings.text)
  const text = asRead(value).normalize('NFC')
  const marks = (graded?.answers ?? []).flatMap((a) => {
    const quote = isClaim(a) ? a.from : a.proof === 'found' ? a.quote : ''
    const spot = quote ? quoteSpot(text, quote) : undefined
    return spot ? [{ id: a.id, spots: [spot], tone: lookOf(v, a).tone }] : []
  })
  const toneOf = (ids: string[]) => (['bad', 'warn'] as const).find((t) => marks.some((m) => ids.includes(m.id) && m.tone === t))
  const name = title ?? (v.settings.text === 'output' ? 'What the step made' : placeWords(v.settings.text).replace(/^./, (c) => c.toUpperCase()))
  return (
    <section className="jd-section" aria-label={name}>
      <h2>{name}</h2>
      {text.trim() ? <div className="jd-text" tabIndex={0} role="region" aria-label="The text">{piecesOf(text, marks).map((p, i) => (p.ids.length ? <mark key={i} data-tone={toneOf(p.ids)}>{p.text}</mark> : p.text))}</div>
        : <p className="muted">{value === undefined ? 'This run has nothing there.' : 'It is empty.'}</p>}
    </section>
  )
}

const lookOf = (v: Version, a: NonNullable<Graded['answers']>[number]): Look => (isClaim(a) ? claimLook(a) : answerLook(a, v.checks.find((c) => c.id === a.id)?.must ?? true))

/** Each question with its answer, the words it rests on and why. For sources: each claim with the passage. */
export function Answers({ v, graded }: { v: Version; graded: Graded }) {
  if (!graded.answers) return v.kind === 'plain' ? null : <p className="small muted">The answers to the questions are not kept any more.</p>
  return (
    <ul className="jd-answers" aria-label="Each question with its answer">
      {graded.answers.map((a) => {
        const look = lookOf(v, a)
        return (
          <li key={a.id} data-tone={look.tone}>
            <Icon name={look.icon} size={18} />
            <div className="jd-answer">
              <span>{isClaim(a) ? a.claim : v.checks.find((c) => c.id === a.id)?.question ?? a.id}</span>
              <span className="jd-word">{look.word}{!isClaim(a) && a.agree !== undefined && a.agree < 1 && <span className="muted"> ({Math.round(a.agree * graded.votes.length)} of {graded.votes.length} times)</span>}</span>
              {a.quote && <blockquote className="jd-quote">{isClaim(a) && a.passage ? `${a.passage}: ` : ''}{`\u201C${a.quote}\u201D`}</blockquote>}
              {a.proof !== 'found' && a.proof !== 'none' && <span className="small muted">These words are not in the {isClaim(a) ? 'source' : 'text'}, so the answer does not count.</span>}
              {a.reason && <span className="small muted">{a.reason}</span>}
            </div>
          </li>
        )
      })}
    </ul>
  )
}

/** The places where a list of runs or the data of one is still on its way. */
export const Waiting = ({ error, retry, what }: { error?: string; retry?: () => void; what: string }) => (error ? <ErrorState what={what} error={error} retry={retry} /> : <Skeleton rows={4} label={`Loading ${what}`} />)
