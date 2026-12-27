/** One review: where it stands in the workflow, what came in, what was read from it, and the answer. */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { POST, PUT, useGet } from '../api'
import { Icon, Spinner, toast } from '../ui'
import { PipelineStrip, type PathStep } from '../PipelineStrip'
import { Original } from '../Original'
import { Readable } from '../Readable'
import { labelOf } from '../readable-value'
import { afterAnswer } from '../run-path'
import { RunDocuments } from '../DocumentView'
import { askAndWhy, asText, correctionsOf, groupsOf, hasFiles, isChoice, isQuote, keyOf, originalOf, piecesOf, readingOrder, rowKey, spotsIn, wordsOf, type Group, type Leaf } from '../review-fields'
import { Meter, Tag, dur, exact, plural, useShortcuts, useStepNames } from '../operate-ui'
import { useWorkflowNames } from '../workflow-names'

export interface Item {
  id: string; runId: string; nodeId: string; workflow: string; question: string; data: any; options: string[] | null; askedAt: string
  customer: string | null; trigger: string | null; source: any; correctionsBefore: number
  dueAt: string | null; alsoWith: string | null; need: number; votes: { by: string; decision: string; at: string }[]
}

const REASONS = ['Wrong customer', 'Not what the workflow is for', 'Information is missing', 'Looks like a duplicate']
const approveOf = (o: string[]) => o.find((x) => /^(approv|accept|yes|ok)/i.test(x)) ?? o[0]
const rejectOf = (o: string[]) => o.find((x) => /^(reject|deny|decline|no\b)/i.test(x)) ?? o.find((x) => x !== approveOf(o))
export const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const VERB: Record<string, string> = { approved: 'Approve', rejected: 'Reject' }
const verb = (s: string) => VERB[s] ?? cap(s)

type Props = { item: Item; index: number; count: number; slaHours: number; slaIsDefault: boolean; now: number; onMove: (by: number) => void; onDone: () => void; onVoted: () => void }

export function ReviewDetail({ item, index, count, slaHours, slaIsDefault, now, onMove, onDone, onVoted }: Props) {
  const { nameOf, hrefOf } = useWorkflowNames()
  const { groups, overall } = useMemo(() => groupsOf(item.data), [item.data])
  const original = useMemo(() => originalOf(item.source), [item.source])
  const way = useGet<{ path?: PathStep[]; madeBy?: Record<string, string> }>(`/v1/reviews/${item.id}`)
  const names = useStepNames([item.workflow])
  const stepName = (id: string) => way.data?.path?.find((s) => s.id === id)?.label ?? names(item.workflow, id)
  const options = item.options?.length ? item.options : ['approved', 'rejected']
  const approve = approveOf(options)
  const reject = rejectOf(options)
  const others = options.filter((o) => o !== approve && o !== reject)
  const nextUp = item.votes.length + 1 >= item.need ? afterAnswer(way.data?.path, approve) : undefined
  const canChange = item.need === 1
  const [typed, setTyped] = useState<Record<string, string>>({})
  const [on, setOn] = useState<string>()
  const [rejecting, setRejecting] = useState(false)
  const [reason, setReason] = useState('')
  const [wrong, setWrong] = useState(false)
  const [busy, setBusy] = useState(false)
  const [armed, setArmed] = useState(false)
  const fields = useRef<HTMLDivElement>(null)
  const reasonRef = useRef<HTMLTextAreaElement>(null)
  // a short pause after an item opens, so a key pressed for the last item cannot answer this one
  useEffect(() => { const id = setTimeout(() => setArmed(true), 500); return () => clearTimeout(id) }, [])
  const waited = now - new Date(item.askedAt).getTime()
  const late = waited > slaHours * 3600e3
  const [ask, why] = askAndWhy(item.question)

  const { changes, changed, bad } = useMemo(() => correctionsOf(groups, typed), [groups, typed])
  const corrected = changed.length > 0
  // whose mistake it was: the steps that gave the corrected fields, else the one that gave the most of them
  const madeBy = way.data?.madeBy ?? {}
  const makers = [...new Set((corrected ? changed.map((c) => c.group) : groups.map((g) => g.key)).map((k) => madeBy[k]).filter((x): x is string => !!x))]
  const to = makers.map(stepName).join(' and ')

  // ---- where each value stands in what came in ----
  const everything = useMemo(() => wordsOf(item.source).join('\n'), [item.source])
  const files = useMemo(() => hasFiles(item.source), [item.source])
  const marks = useMemo(() => {
    const now = new Map(changed.map((c) => [keyOf(c.leaf.path), c.now]))
    return groups.filter((g) => !isPassedOn(g, item.source)).flatMap((g) => g.leaves).map((l) => { const id = keyOf(l.path); return { id, value: now.has(id) ? now.get(id) : l.value } })
  }, [groups, changed, item.source]).filter((m) => !isChoice(m.value))
  const paint = (text: string) => piecesOf(text, marks.map((m) => ({ id: m.id, spots: spotsIn(text, m.value) }))).map((p, i) => (p.ids.length
    ? <mark key={i} data-on={(on && p.ids.includes(on)) || undefined} title={`Read as ${p.ids.map((id) => labelOf(String(JSON.parse(id).at(-1)))).join(', ')}`} onClick={() => fields.current?.querySelector<HTMLElement>(`[data-leaf="${CSS.escape(p.ids[0]!)}"]`)?.focus()} onMouseEnter={() => setOn(p.ids[0])} onMouseLeave={() => setOn(undefined)}>{p.text}</mark>
    : p.text))
  /** A step without a prompt gave it: it was looked up or worked out, so nobody expects it in the original. */
  const added = (l: Leaf) => Object.keys(madeBy).length > 0 && !madeBy[String(l.path[0])]
  /** Not one word of it is in what came in, though a value like this is normally copied from there. */
  const nowhere = (l: Leaf) => !added(l) && isQuote(l.value) && !spotsIn(everything, l.value).length

  const send = async (decision: string) => {
    if (busy || !armed || bad.length) return
    setBusy(true)
    const comment = reason.trim()
    try {
      const r = await POST<{ left?: number }>(`/v1/reviews/${item.id}/answer`, { decision, ...(corrected ? { changes } : {}), ...(comment ? { comment } : {}) })
      if (r.left) {
        toast(`Your yes is counted. ${r.left === 1 ? 'One more person has' : `${r.left} more people have`} to approve.`)
        setBusy(false)
        onVoted()
        return
      }
      // a rejection says nothing about the reading by itself: a duplicate is read well and still rejected
      let marked = corrected
      if (decision === reject && wrong && !corrected) {
        try { await PUT(`/v1/runs/${item.runId}/human-label`, { label: 'fail', ...(makers.length === 1 ? { nodeId: makers[0] } : {}), note: comment }); marked = true } catch (e) { toast(`The answer is in, but the feedback was not saved: ${(e as Error).message}`, true); onDone(); return }
      }
      toast(`${cap(decision)}. The run carries on.${marked ? ` Sent as negative feedback${to ? ` to ${to}` : ''}${corrected ? ', with your corrected output' : ''}.` : ''}`)
      onDone()
    } catch (e) {
      toast((e as Error).message, true)
      setBusy(false)
    }
  }
  const startReject = () => { setRejecting(true); setTimeout(() => reasonRef.current?.focus(), 0) }
  useShortcuts({
    j: () => onMove(1), k: () => onMove(-1), arrowdown: () => onMove(1), arrowup: () => onMove(-1),
    a: () => { if (!rejecting && approve) void send(approve) },
    e: (ev) => { ev.preventDefault(); fields.current?.querySelector<HTMLElement>('input, textarea, select')?.focus() },
    r: startReject,
    escape: () => setRejecting(false),
  }, !busy)

  const undo = (id: string) => setTyped(({ [id]: _, ...rest }) => rest)
  const field = (l: Leaf, cell?: boolean) => {
    const id = keyOf(l.path)
    const was = changed.find((c) => c.leaf === l)
    const common = {
      'data-leaf': id, 'data-edited': !!was || undefined, 'data-nowhere': (!was && !files && nowhere(l)) || undefined, disabled: !canChange, 'aria-invalid': bad.includes(l) || undefined,
      'aria-label': cell ? `${labelOf(l.key)}, row ${Number(l.path[1]) + 1}` : labelOf(l.key),
      onFocus: () => setOn(id), onBlur: () => setOn(undefined),
      onKeyDown: (e: KeyboardEvent<HTMLElement>) => { if (e.key === 'Escape') { undo(id); e.currentTarget.blur() } },
      ...(cell && was ? { title: `Was ${asText(l.value) || 'empty'}. Press Esc in the field to undo.` } : {}),
    }
    const text = typed[id] ?? asText(l.value)
    const set = (v: string) => setTyped((t) => ({ ...t, [id]: v }))
    if (typeof l.value === 'boolean') return <select {...common} value={text} onChange={(e) => set(e.target.value)}><option value="true">Yes</option><option value="false">No</option></select>
    if (!cell && (text.length > 70 || text.includes('\n') || (l.value !== null && typeof l.value === 'object'))) return <textarea {...common} className={typeof l.value === 'object' ? 'mono' : undefined} rows={Math.min(14, text.split('\n').reduce((n, x) => n + 1 + Math.floor(x.length / 38), 0))} value={text} onChange={(e) => set(e.target.value)} />
    return <input {...common} type={typeof l.value === 'number' ? 'number' : 'text'} step="any" value={text} placeholder={l.value === null || l.value === undefined ? (cell ? 'None' : 'Nothing found') : undefined} onChange={(e) => set(e.target.value)} />
  }

  const passed = groups.filter((g) => isPassedOn(g, item.source))
  // short values first, then the lists, in the order a person reads them
  const place = readingOrder(groups.map((g) => g.key))
  const listsLast = (g: Group) => (g.shape === 'table' ? 1 : g.shape === 'raw' && g.value !== null ? 2 : 0)
  const read = groups.filter((g) => !passed.includes(g)).sort((a, b) => listsLast(a) - listsLast(b) || place.indexOf(a.key) - place.indexOf(b.key))
  /** As wide as the longest value in the column, within reason. */
  const widthOf = (g: Group, c: string) => `calc(${Math.min(24, Math.max(4, ...g.leaves.filter((l) => l.key === c).map((l) => asText(l.value).length + 1)))}ch + 26px)`
  /** A table with many columns gets the whole width, under the original and the other values. */
  const isWide = (g: Group) => g.shape === 'table' && g.columns.length > 4
  const row = (g: Group, l: Leaf, sure: number | undefined, missing: boolean) => {
    const id = keyOf(l.path)
    const was = changed.find((c) => c.leaf === l)
    return (
      <li key={id} data-edited={!!was} data-missing={missing && !was} data-on={on === id || undefined} onMouseEnter={() => setOn(id)} onMouseLeave={() => setOn(undefined)}>
        <span className="rv-key" title={l.key}>{labelOf(l.key)}</span>
        <span className="rv-val">
          {field(l)}
          {was ? <span className="rv-note" data-tone="a"><span>Was <s>{asText(l.value).slice(0, 80) || 'empty'}</s></span><button type="button" className="linklike" onClick={() => undo(id)}>Undo</button></span>
            : missing ? <span className="rv-note" data-tone="b">Missing: nothing was found for it</span>
              : nowhere(l) ? <span className="rv-note" data-tone={files ? undefined : 'w'}>{files ? 'Not in the text. Look in the attached file.' : 'Not written in the original'}</span>
                : added(l) && isQuote(l.value) && !spotsIn(everything, l.value).length ? <span className="rv-note">Added by the workflow, not read from the original</span> : null}
        </span>
        {sure !== undefined && <span className="rv-conf"><Meter value={sure} label={`${labelOf(g.key)}: ${Math.round(sure * 100)} percent sure`} tone={sure >= 0.8 ? 'g' : sure >= 0.5 ? 'w' : 'b'} /><span className="small op-num">{Math.round(sure * 100)}%</span></span>}
      </li>
    )
  }
  const group = (g: Group): ReactNode => {
    if (g.shape === 'one' || g.shape === 'raw') return row(g, g.leaves[0]!, g.sure, g.missing)
    if (g.shape === 'fields' && g.key === 'fields') return g.leaves.map((l) => row(g, l, g.sureOf[l.key], groupsMissing(item.data, l.key)))
    const gone = !files && g.leaves.some((l) => nowhere(l) && !changed.some((c) => c.leaf === l))
    return (
      <li key={g.key} className="rv-group">
        <span className="rv-group-head"><span className="rv-key">{labelOf(g.key)}</span>{g.sure !== undefined && <span className="rv-conf"><Meter value={g.sure} label={`${labelOf(g.key)}: ${Math.round(g.sure * 100)} percent sure`} tone={g.sure >= 0.8 ? 'g' : g.sure >= 0.5 ? 'w' : 'b'} /><span className="small op-num">{Math.round(g.sure * 100)}%</span></span>}</span>
        {g.shape === 'fields' ? <ul className="rv-fields">{g.leaves.map((l) => row(g, l, undefined, false))}</ul> : (
          <div className="rv-table" role="region" aria-label={labelOf(g.key)} tabIndex={0}>
            <table>
              <thead><tr>{g.columns.map((c) => <th key={c} scope="col" style={{ minWidth: widthOf(g, c) }}>{labelOf(c)}</th>)}{canChange && <th className="rv-out"><span className="sr">Take out</span></th>}</tr></thead>
              <tbody>{(g.value as object[]).map((_, i) => {
                const gone = typed[rowKey(g.key, i)] !== undefined
                return (
                  <tr key={i} data-gone={gone || undefined}>
                    {g.columns.map((c) => { const l = g.leaves.find((x) => x.path[1] === i && x.key === c); return <td key={c} onMouseEnter={() => l && setOn(keyOf(l.path))} onMouseLeave={() => setOn(undefined)}>{l && (gone ? <s>{typeof l.value === 'boolean' ? (l.value ? 'Yes' : 'No') : asText(l.value)}</s> : field(l, true))}</td> })}
                    {canChange && <td className="rv-out">{gone ? <button type="button" className="linklike" onClick={() => undo(rowKey(g.key, i))}>Undo</button>
                      : <button type="button" className="sm quiet" aria-label={`Take out row ${i + 1}`} title="Take out this row" onClick={() => setTyped((t) => ({ ...t, [rowKey(g.key, i)]: '' }))}><Icon name="trash" size={14} /></button>}</td>}
                  </tr>
                )
              })}</tbody>
            </table>
          </div>
        )}
        {g.shape === 'table' && gone && <span className="rv-note" data-tone="w">A value with a dashed line is not written in the original</span>}
      </li>
    )
  }

  return (
    <section className="rv-detail" aria-label={item.question}>
      <header className="rv-head">
        <div className="col" style={{ gap: 2 }}>
          <span className="small muted"><a className="rv-flow" href={hrefOf(item.workflow)}>{nameOf(item.workflow)}</a>{item.customer ? ` for ${item.customer}` : ''}{item.trigger ? `, started by ${item.trigger}` : ''}, <a href={`#/runs/${item.runId}`}>open the run</a></span>
          <h2 className="op-wrap">{ask}</h2>
          {why && <p className="op-wrap" style={{ margin: 0 }}><b style={{ color: 'var(--bad)' }}>Why it stopped:</b> {why}</p>}
          {item.alsoWith && <span className="small">Nobody answered in time. Now also with: {item.alsoWith}</span>}
          {item.need > 1 && <span className="small">{item.votes.length} of {item.need} people said yes{item.votes.length > 0 && <>: <b className="op-wrap">{item.votes.map((v) => v.by).join(', ')}</b></>}. Where more than one person approves, nobody can change the values.</span>}
          {item.dueAt && <span className="small">Answer before {exact(item.dueAt)}</span>}
        </div>
        <span className="small muted" title={exact(item.askedAt)}>{late ? <span style={{ color: 'var(--bad)' }}>Late by {dur(waited - slaHours * 3600e3)}</span> : `Waiting ${dur(waited)}`}. Target {slaHours} h{slaIsDefault ? <>, <a href="#/alerts">change it</a></> : ''}</span>
      </header>
      <PipelineStrip steps={way.data?.path ?? [{ id: item.nodeId, label: names(item.workflow, item.nodeId), kind: 'review', state: 'now' }]} runId={item.runId} lit={corrected || wrong ? makers : undefined} />

      <div className="rv-panes" ref={fields}>
        <div className="rv-pane rv-paper"><h3>{original?.from ? 'The email' : 'The original'}</h3><RunDocuments runId={item.runId}><Original value={item.source} paint={paint} /></RunDocuments></div>
        <div className="rv-pane">
          <div className="row" style={{ justifyContent: 'space-between' }}><h3>The result. Change anything that is wrong.</h3>{overall !== undefined && <span className="row small"><Meter value={overall} label={`Overall ${Math.round(overall * 100)} percent sure`} tone={overall >= 0.8 ? 'g' : overall >= 0.5 ? 'w' : 'b'} />{Math.round(overall * 100)}% sure</span>}</div>
          {groups.length === 0 ? <Readable value={item.data} title="Result" /> : read.length === 0
            ? <p className="small muted">Nothing was read from it. This step passes the original on to you as it came in.</p>
            : <ul className="rv-fields" aria-label="Values of the result">{read.filter((g) => !isWide(g)).map(group)}</ul>}
          {passed.length > 0 && <details className="rv-passed"><summary className="small">Passed on unchanged ({passed.length})</summary><ul className="rv-fields">{passed.map(group)}</ul></details>}
          {item.correctionsBefore > 0 && <p className="small muted">People have corrected this step {plural(item.correctionsBefore, 'time')} before. What they changed is under Answered.</p>}
        </div>
        {read.some(isWide) && <ul className="rv-fields rv-wide" aria-label="Lists of the result">{read.filter(isWide).map(group)}</ul>}
      </div>

      <footer className="rv-actions">
      {rejecting ? (
        <div className="rv-reject" role="group" aria-label="Why reject">
          <label className="field">Why are you rejecting this? The reason is kept with the run.<textarea ref={reasonRef} rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="For example: the order is for a customer we do not serve." /></label>
          <div className="row">{REASONS.map((x) => <button key={x} className="sm" onClick={() => setReason(x)}>{x}</button>)}</div>
          {corrected ? <FeedbackLine to={to} n={changed.length} /> : <label className="rv-check"><input type="checkbox" checked={wrong} onChange={(e) => setWrong(e.target.checked)} />{to ? <span><b>{to}</b> got this wrong. Send it as negative feedback.</span> : 'The workflow got this wrong. Send it as negative feedback.'}</label>}
        </div>
      ) : corrected && (
        <div className="rv-reject" role="group" aria-label="Your feedback">
          <FeedbackLine to={to} n={changed.length} />
          <input type="text" aria-label="What went wrong? You can leave this empty." value={reason} onChange={(e) => setReason(e.target.value)} placeholder="What went wrong? Optional, for example: the letter O was read as a zero." />
        </div>
      )}
      {bad.length > 0 && <p className="small" role="alert" style={{ color: 'var(--bad)' }}>Check {[...new Set(bad.map((l) => labelOf(l.key)))].join(', ')}: that is not a valid value for the field.</p>}

        <div className="row">
          {rejecting && reject ? <>
            <button className="op-danger" disabled={busy || !armed || !reason.trim() || bad.length > 0} onClick={() => send(reject)}>{busy ? <Spinner /> : `${verb(reject)} with this reason`}</button>
            <button disabled={busy} onClick={() => setRejecting(false)}>Cancel <kbd>Esc</kbd></button>
            {!reason.trim() && <span className="small muted">A reason is needed.</span>}
          </> : <>
            <button className="pri" disabled={busy || !armed || bad.length > 0} onClick={() => approve && send(approve)}>{busy ? <Spinner /> : <>{verb(approve ?? 'approved')}{corrected && ` with ${plural(changed.length, 'correction')}`} <kbd>A</kbd></>}</button>
            {nextUp && <span className="small muted">Next step: {nextUp}</span>}
            {reject && <button disabled={busy} onClick={startReject}>{verb(reject)} <kbd>R</kbd></button>}
            {others.map((o) => <button key={o} disabled={busy || !armed || bad.length > 0} onClick={() => send(o)}>{cap(o)}</button>)}
            {corrected && <button className="quiet" disabled={busy} onClick={() => setTyped({})}><Icon name="undo" size={14} />Undo all</button>}
          </>}
        </div>
        <div className="row small muted">
          <button className="sm" onClick={() => onMove(-1)} disabled={index === 0} aria-label="Previous item">Previous <kbd>K</kbd></button>
          <span>{index + 1} of {count}</span>
          <button className="sm" onClick={() => onMove(1)} disabled={index >= count - 1} aria-label="Next item">Next <kbd>J</kbd></button>
        </div>
      </footer>
    </section>
  )
}

const groupsMissing = (data: any, key: string) => Array.isArray(data?.missing) && data.missing.includes(key)
/** A value that is the same in what came in was not read by anybody: the step only handed it on. */
function isPassedOn(g: Group, source: any) {
  return source !== null && typeof source === 'object' && g.value !== null && g.key in source && JSON.stringify(source[g.key]) === JSON.stringify(g.value)
}

function FeedbackLine({ to, n }: { to: string; n: number }) {
  return <span className="rv-feedback"><Tag tone="b">Negative feedback</Tag><span>{n === 1 ? 'Your correction goes' : `Your ${n} corrections go`} {to ? <>to <b>{to}</b></> : 'to the step that read it'} as the output it should have given.</span></span>
}
