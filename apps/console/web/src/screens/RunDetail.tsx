/** One run: the way it took through the workflow, and under it the email with the result, or the step that was chosen. */
import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { GET, POST, PUT, useGet, Hosted } from '../api'
import { Canvas, type Graph, type GNode } from '../Canvas'
import { Icon, PageHead, Spinner, Tabs, toast, useDialog } from '../ui'
import { Confirm, EmptyState, ErrorState, Skeleton, StatusPill, ago, dur, exact, num, plural, short, usd, useNarrow, useQuery } from '../operate-ui'
import { DataBoxes } from '../Readable'
import { inWords, labelOf, type BoxFields, type FieldOrder } from '../readable-value'
import { titleOf } from '../review-fields'
import { PipelineStrip } from '../PipelineStrip'
import { runPath, stepOf } from '../run-path'
import { RunDocuments } from '../DocumentView'
import { PracticeNotice } from '../PracticeNotice'
import { answerName, onPlan } from '../RunWith'
import { envOfLabel } from '../practice'
import { runCustomerLine } from '../customer-view'
import { findSpan, firstSpan, nameOf, openFor, walk, withChildren, type Span, type Trace } from '../waterfall'
import { BoxPane, CallPane, ItemPane, LoopPane, PausePane, RunPane, stepUrl, type Ctx, type RunSummary, type Step } from './RunPanes'
import { Waterfall } from './RunWaterfall'
import { playgroundLink } from './Playground'
import { useWorkflowNames } from '../workflow-names'

type View = 'steps' | 'time' | 'flow' | 'replays'
const VIEWS: View[] = ['steps', 'time', 'flow', 'replays']
const CALLS = ['model', 'tool', 'database', 'http']

export function RunDetail({ id }: { id: string }) {
  const { nameOf, hrefOf } = useWorkflowNames()
  const hosted = useContext(Hosted)
  const Q = useQuery()
  const narrow = useNarrow(1000)
  const [pace, setPace] = useState<number | undefined>(1500)
  const run = useGet<RunSummary>(`/v1/runs/${id}?view=summary`, { every: pace })
  const status = run.data?.run.status
  const live = !!status && ['queued', 'running'].includes(status)
  // a very long run takes the server a moment to read: it is asked for less often
  const [heavy, setHeavy] = useState(false)
  const tracePace = pace && heavy ? Math.max(pace, 6000) : pace
  const loaded = useGet<Trace>(`/v1/runs/${id}/trace`, { every: tracePace })
  useEffect(() => { if (status) setPace(live ? 1500 : status === 'waiting' ? 5000 : undefined) }, [status, live])
  useEffect(() => setHeavy((loaded.data?.totals.spans ?? 0) > 1000), [loaded.data])
  const wf = run.data?.run.workflow
  const g = useGet<{ graph: Graph; fields?: Record<string, { in: FieldOrder; out: FieldOrder }>; ir: any }>(wf ? `/v1/workflows/${wf}/graph?bundle=${run.data!.run.bundleId}` : null)
  const [naming, setNaming] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const [pages, setPages] = useState<{ parent: string; children: Span[] }[]>([])
  const detail = useRef<HTMLDivElement>(null)

  const meta = useMemo(() => Object.fromEntries((g.data?.graph.nodes ?? []).map((n) => [n.id, n])) as Record<string, GNode>, [g.data])
  // a box without a name of its own is called by its id, written as words; the id stands beside a name that says something else
  const label = useMemo(() => (n: string) => (meta[n] && meta[n].label !== n ? meta[n].label : labelOf(n)), [meta])
  const idOf = useMemo(() => (n: string) => (label(n).toLowerCase() === labelOf(n).toLowerCase() ? undefined : n), [label])
  const boxes = useMemo<BoxFields>(() => Object.fromEntries([...(g.data?.graph.nodes ?? [])].sort((a, b) => a.x - b.x || a.y - b.y).map((n) => [n.id, { label: label(n.id), ...g.data?.fields?.[n.id] }])), [g.data, label])
  /** Boxes that were looked at or pointed at: choosing one shows it at once, and it is still asked for again. */
  const steps = useRef(new Map<string, Step>())
  const resting = useRef<number | undefined>(undefined)
  const trace = useMemo(() => loaded.data && { ...loaded.data, root: pages.reduce((r, p) => withChildren(r, p.parent, p.children), loaded.data.root) }, [loaded.data, pages])

  // ---- which row is chosen: the address says it, else what failed, what waits, or the run ----
  const view = VIEWS.find((v) => v === Q.get('view')) ?? 'steps'
  const box = Q.get('box')
  const visit = Number(Q.get('visit')) || undefined
  const spanId = Q.get('span')
  const chosen = useMemo(() => {
    if (!trace) return undefined
    const hit = spanId ? findSpan(trace.root, (s) => s.id === spanId) : box ? findSpan(trace.root, (s) => (s.kind === 'box' || s.kind === 'loop') && s.node === box && (!visit || s.visit === visit)) : undefined
    if (hit) return hit
    if (box) return { parents: [] as Span[] } // a box the trace had no room for: its own data is still there
    // a failure opens at the step that failed; a question is shown with the email it is about
    const first = trace.root.state === 'failed' ? firstSpan(trace.root) : trace.root
    return findSpan(trace.root, (s) => s === first)!
  }, [trace, spanId, box, visit])
  const span = chosen && 'span' in chosen ? chosen.span : undefined
  const above = openFor(chosen?.parents ?? []).join(' ')
  // the rows above the chosen one open once, so that a person can fold them again
  useEffect(() => { if (above) setOpen((o) => new Set([...o, ...above.split(' ')])) }, [above])

  if (run.error && !run.data) return <><PageHead title="Run" /><ErrorState what="the run" error={run.error} retry={run.reload} /></>
  if (!run.data) return <><PageHead title="Run" sub="Loading" /><Skeleton rows={8} label="Loading the run" /></>
  const d = run.data
  const r = d.run
  const root = trace?.root
  const waiting = d.reviews.find((x) => x.status === 'asked')
  const failed = root && r.status === 'failed' ? firstSpan(root) : undefined
  const failedBox = failed?.kind === 'box' ? failed : undefined
  const modelBox = root && findSpan(root, (s) => s.kind === 'box' && !!s.model)?.span

  const select = (s: Span, tab?: string, step?: string) => {
    const stay = view === 'time' ? 'time' : undefined
    if (s.kind === 'box') Q.set({ view: stay, box: s.node, visit: (s.visit ?? 1) > 1 ? String(s.visit) : undefined, span: undefined, step: undefined, tab })
    else Q.set({ view: stay, span: s.id, step, box: undefined, visit: undefined, tab: undefined })
    // under the pipeline or the list on a phone: show it
    if (narrow && s.kind !== 'run') setTimeout(() => detail.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 60)
  }
  const cancel = async () => {
    setBusy(true)
    try { await POST(`/v1/runs/${id}/cancel`); toast('Run cancelled.'); setCancelling(false); run.reload(); loaded.reload() } catch (e) { toast((e as Error).message, true) } finally { setBusy(false) }
  }
  const more = async (parent: Span, offset: number, count: number) => {
    try {
      const page = await GET<{ children: Span[] }>(`/v1/runs/${id}/trace?span=${encodeURIComponent(parent.id)}&offset=${offset}&limit=${count}`)
      setPages((p) => [...p, { parent: parent.id, children: page.children }])
    } catch (e) { toast((e as Error).message, true) }
  }
  const skips = (n: string) => g.data?.ir?.nodes?.[n]?.config?.on_fail === 'skip'
  const ctx: Ctx | undefined = trace && { run: d, trace, meta, label, idOf, boxes, skips, steps: steps.current, select, every: tracePace }
  const near = (s: Span) => {
    const url = s.kind === 'box' && s.end !== null ? stepUrl(id, s.node!, s.visit!) : undefined
    clearTimeout(resting.current)
    if (!url || steps.current.has(url)) return
    // only a row the pointer rests on, not every row it passes
    resting.current = window.setTimeout(() => void GET<Step>(url).then((x) => steps.current.set(url, x), () => undefined), 80)
  }
  const t = trace?.totals
  // the names come with the workflow: ids are not shown for a moment first
  const named = !!g.data || !!g.error || !r.bundleId
  const way = root && named && runPath(root, g.data?.graph, label, { asks: waiting?.nodeId, complete: trace.shown >= trace.totals.spans })
  const picked = way ? stepOf(way.steps, span, chosen?.parents ?? [], Q.get('step')) ?? (span ? undefined : box ?? undefined) : undefined
  const name = titleOf(r.input, nameOf(r.workflow))

  const detailOf = trace && ctx && root && (
    <section className="rp-detail" aria-label={span?.kind === 'run' ? 'What came in and what came out' : 'Details of the chosen step'} ref={detail}>
      {span?.kind !== 'run' && <Crumbs parents={chosen?.parents.length ? chosen.parents : [root]} label={label} onPick={select} />}
      <DataBoxes.Provider value={boxes}><RunDocuments runId={id}><Detail key={span?.id ?? `${box}:${visit}`} ctx={ctx} span={span} parents={chosen?.parents ?? []} box={box} visit={visit ?? 1} tab={Q.get('tab')} onTab={(x) => Q.set({ tab: x })}>
        {!live && <RunVerdict id={id} />}
      </Detail></RunDocuments></DataBoxes.Provider>
    </section>
  )

  return (
    <>
      <PageHead title={<><a href="#/runs" className="muted" style={{ textDecoration: 'none' }}>Runs</a> / {inWords(name)}</>} sub={(
        <span className="rp-facts">
          <span><a href={hrefOf(r.workflow)}>{nameOf(r.workflow)}</a>{r.askedWorkflow && ` instead of ${r.askedWorkflow}`}{r.customer && <> for {r.customerName ? <a href={`#/customers/${encodeURIComponent(r.customer)}`}>{r.customerName}</a> : r.customer}</>}{r.customer ? runCustomerLine(r) : runCustomerLine(r) && `, ${runCustomerLine(r)}`}</span>
          <span>{r.trigger ? `${r.trigger}, ` : ''}{exact(r.startedAt ?? r.createdAt)}</span>
          {root && <span>{live ? 'working for' : 'worked'} {dur(root.workMs)}</span>}
          {t && t.waitMs > 0 && <span>waited {dur(t.waitMs)}{t.personMs >= t.waitMs * 0.9 ? ' for a person' : ''}</span>}
          {r.answeredBy.length > 0 && <span>answered by {[...new Set(r.answeredBy.map(answerName))].join(', ')}</span>}
          <span title={`${num(r.tokens)} tokens`}>{usd(r.costUsd)}{r.costUsd === 0 && r.answeredBy.some(onPlan) && ' on your plan'}</span>
        </span>
      )}>
        <StatusPill status={r.status} />
        {(live || r.status === 'waiting') && <button className="sm" onClick={() => setCancelling(true)}>Cancel the run</button>}
        {r.status === 'finished' && r.mode !== 'replay' && <button className="sm" onClick={() => setNaming(true)}>Save as a test case</button>}
        {!hosted && !live && !r.purged && <a className={waiting ? 'btn sm' : 'btn sm pri'} href={playgroundLink(r.workflow, { run: id, step: (span?.kind === 'box' && span.model ? span : failedBox ?? modelBox)?.node })}>Test a change in Playground</a>}
        {waiting && <a className="btn sm pri" href={`#/review/${waiting.id}`}>Answer</a>}
      </PageHead>
      <details className="small muted">
        <summary>Details</summary>
        <span title={id}>run {short(id)}</span>
        {r.bundleId && <span>, version <a href={`#/deployments/${r.workflow}`}>{short(r.bundleId)}</a></span>}
      </details>

      {r.status === 'failed' && (
        <div className="notice bad op-stack" role="alert">
          {failedBox ? <b>Failed at <button type="button" className="linklike" onClick={() => select(failedBox)}>{label(failedBox.name)}</button>{(failedBox.attempt ?? 1) > 1 ? ` after ${failedBox.attempt} tries` : ''}</b> : <b>This run failed</b>}
          <span className="op-wrap">{(failedBox?.error && r.error?.includes(failedBox.error) ? failedBox.error : r.error ?? failedBox?.error) ?? 'No reason was recorded.'}</span>
        </div>
      )}
      {r.parentRunId && <p className="small">Made from <a href={`#/runs/${r.parentRunId}`}>run {short(r.parentRunId)}</a>.{span?.kind !== 'run' && root && <> <button type="button" className="linklike" onClick={() => select(root)}>Compare the results</button></>}</p>}

      {!named && <div className="rp-way-soon" aria-hidden="true" />}
      {way && way.steps.length > 0 && (
        <div className="rp-way">
          <PipelineStrip steps={way.steps} picked={picked} onPick={(s) => (s.span && picked !== s.id ? select(s.span, undefined, s.id) : select(root!))} />
          {way.later.length > 0 && <details className="small muted"><summary>{plural(way.later.length, 'other step')} of the workflow did not run</summary>{way.later.map(label).join(', ')}</details>}
        </div>
      )}

      <Tabs label="Run details" value={view} onChange={(v) => Q.set({ view: v === 'steps' ? undefined : v })} tabs={[['steps', 'Steps'], ['time', 'Time and cost'], ['flow', 'Flow'], ...(d.replays.length ? [['replays', `Made from it (${d.replays.length})`] as ['replays', string]] : [])]} />

      {(view === 'steps' || view === 'time') && (!trace || !ctx || !root ? (loaded.error ? <ErrorState what="the steps of this run" error={loaded.error} retry={loaded.reload} /> : <Skeleton rows={8} label="Loading the steps" />) : (
        <>
          {(trace.shown < trace.totals.spans || trace.callsLeftOut > 0) && <p className="small muted">{num(trace.shown)} of {num(trace.totals.spans)} steps are loaded. Open a step to load the rest of it.{trace.callsLeftOut > 0 ? ` The oldest ${num(trace.callsLeftOut)} calls are only in their steps.` : ''}</p>}
          {view === 'steps' ? detailOf : (
            <div className="card flush rp-split">
              <div className="rp-side">
                <Waterfall trace={trace} selected={span?.id ?? ''} onSelect={(s) => select(s)} onNear={near} label={label} idOf={idOf} kindOf={(n) => meta[n]?.kind} open={open} setOpen={setOpen} onMore={more} />
              </div>
              {detailOf}
            </div>
          )}
        </>
      ))}
      {view === 'flow' && <Flow graph={g} root={root} selected={box || null} onSelect={(n) => { const hit = root && findSpan(root, (s) => (s.kind === 'box' || s.kind === 'loop') && s.node === n); if (hit) select(hit.span); else { Q.set({ view: undefined, box: n, span: undefined, visit: undefined, tab: undefined }) } }} />}
      {view === 'replays' && <ReplaysTab run={d} />}
      {r.bundleId && r.mode !== 'replay' && <PracticeNotice workflow={r.workflow} bundle={r.bundleId} env={envOfLabel(r.label)} />}

      {naming && <NameCaseDialog id={id} suggested={`${nameOf(r.workflow)} ${short(id)}`} onClose={() => setNaming(false)} />}
      {cancelling && (
        <Confirm title="Cancel this run?" confirm="Cancel the run" danger busy={busy} onConfirm={cancel} onCancel={() => setCancelling(false)}>
          <p>The run stops where it is and any question waiting for a person is closed. Steps that already ran are kept in the record. A cancelled run cannot be resumed.</p>
        </Confirm>
      )}
    </>
  )
}

/** The details for whatever row is chosen. */
function Detail({ ctx, span, parents, box, visit, tab, onTab, children }: { ctx: Ctx; span?: Span; parents: Span[]; box: string; visit: number; tab: string; onTab: (t: string | undefined) => void; children?: React.ReactNode }) {
  if (!span) return <BoxPane ctx={ctx} node={box} visit={visit} initialTab={tab} onTab={onTab} />
  if (span.kind === 'run') return <RunPane ctx={ctx}>{children}</RunPane>
  if (span.kind === 'loop') return <LoopPane ctx={ctx} span={span} />
  if (span.kind === 'item') return <ItemPane ctx={ctx} span={span} loop={parents.at(-1)} />
  if (CALLS.includes(span.kind)) return <CallPane ctx={ctx} span={span} />
  if (span.kind === 'pause' || span.kind === 'queue') return <PausePane ctx={ctx} span={span} />
  // a try and a person's answer are parts of a box
  const own = span.kind === 'box' ? span : [...parents].reverse().find((p) => p.kind === 'box')
  return <BoxPane ctx={ctx} node={span.node!} visit={span.visit!} span={own} attempt={span.kind === 'try' ? span.attempt : undefined} initialTab={tab} onTab={onTab} />
}

/** The way back from a step, an item or a call to what it is part of. */
function Crumbs({ parents, label, onPick }: { parents: Span[]; label: (n: string) => string; onPick: (s: Span) => void }) {
  return (
    <nav className="rp-crumbs small" aria-label="Back to what this is part of">
      <Icon name="chevronLeft" size={14} />
      {parents.map((p) => <span key={p.id}><button type="button" className="linklike" onClick={() => onPick(p)}>{nameOf(p, label)}</button></span>)}
    </nav>
  )
}

function Flow({ graph: g, root, selected, onSelect }: { graph: { data?: { graph: Graph }; error?: string; reload: () => void }; root?: Span; selected: string | null; onSelect: (n: string) => void }) {
  const { statuses, notes } = useMemo(() => {
    const statuses: Record<string, string> = {}
    const notes: Record<string, string> = {}
    if (root) walk(root, (s) => {
      if (s.kind !== 'box' && s.kind !== 'loop') return
      statuses[s.name] = s.state
      notes[s.name] = `${dur(s.ms)}${s.costUsd ? ` · ${usd(s.costUsd)}` : ''}${(s.attempt ?? 1) > 1 ? ` · try ${s.attempt}` : ''}${s.kind === 'loop' && s.count !== undefined ? ` · ${plural(s.count, 'item')}` : ''}`
    })
    return { statuses, notes }
  }, [root])
  return (
    <div className="op-flow" aria-label="The workflow with the status of each step">
      {g.data ? <Canvas graph={g.data.graph} statuses={statuses} notes={notes} selected={selected} onSelect={onSelect} /> : g.error ? <ErrorState what="the workflow picture" error={g.error} retry={g.reload} /> : <Skeleton rows={6} label="Loading the workflow" />}
    </div>
  )
}

function ReplaysTab({ run }: { run: RunSummary }) {
  return (
    <section className="card flush">
      {run.replays.length === 0 ? <EmptyState title="Nothing has been made from this run">Use Test a change in Playground to run it again with another input, prompt or model. Each attempt shows up here with its cost, and you can compare its result with this one.</EmptyState> : (
        <ul className="op-cards" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
          {run.replays.map((x) => (
            <li key={x.id}><a className="op-rowcard" href={`#/runs/${x.id}?span=run`}><span className="top"><span className="row"><StatusPill status={x.status} /><b className="op-mono">{short(x.id)}</b></span><span className="small muted">{ago(x.createdAt)}</span></span><span className="meta"><span>{usd(x.costUsd)}</span><span>{x.mode}</span><span>Open it to compare its result with this run</span></span></a></li>
          ))}
        </ul>
      )}
    </section>
  )
}

/** Asks for a name, then saves the finished run as a test case. */
function NameCaseDialog({ id, suggested, onClose }: { id: string; suggested: string; onClose: () => void }) {
  const dialog = useDialog<HTMLDivElement>()
  const [name, setName] = useState(suggested)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const save = async () => {
    setBusy(true)
    setError(undefined)
    try {
      await POST(`/v1/runs/${id}/mark-correct`, { name: name.trim() })
      toast('Saved as a test case.')
      onClose()
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <div ref={dialog} className="modal" role="dialog" aria-modal="true" aria-labelledby="mc-title" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <form className="card" onSubmit={(e) => { e.preventDefault(); void save() }}>
        <h2 id="mc-title">Save as a test case</h2>
        <p className="muted small">The input and the result of this run become a test case. Later versions of the workflow are scored by how closely they reproduce this result.</p>
        <label className="field">Name<input type="text" autoFocus value={name} onChange={(e) => setName(e.target.value)} /></label>
        {error && <div className="notice bad" role="alert">{error}</div>}
        <div className="row"><button type="submit" className="pri" disabled={busy || !name.trim()}>{busy ? <Spinner /> : 'Save the test case'}</button><button type="button" onClick={onClose}>Cancel</button></div>
      </form>
    </div>
  )
}

/** Lets a person mark a finished run as good (pass) or bad (fail). Saved through the existing human-label API. */
function RunVerdict({ id }: { id: string }) {
  const earlier = useGet<{ label: 'pass' | 'fail' | null; note: string | null }>(`/v1/runs/${id}/human-label`)
  const [saved, setSaved] = useState<'pass' | 'fail'>()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState<string>()
  const save = async (label: 'pass' | 'fail') => {
    setBusy(label)
    try {
      await PUT(`/v1/runs/${id}/human-label`, { label, ...(note.trim() ? { note: note.trim() } : {}) })
      setSaved(label)
      toast(label === 'pass' ? 'Marked as good.' : 'Marked as bad.')
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(undefined)
    }
  }
  const now = saved ?? earlier.data?.label
  return (
    <section className="rp-verdict" aria-label="Rate this run">
      <span>Was this run good?</span>
      <button className="sm" aria-pressed={now === 'pass'} disabled={!!busy} onClick={() => save('pass')}>{busy === 'pass' ? <Spinner /> : 'Yes'}</button>
      <button className="sm" aria-pressed={now === 'fail'} disabled={!!busy} onClick={() => save('fail')}>{busy === 'fail' ? <Spinner /> : 'No'}</button>
      <input type="text" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note" aria-label="Note" />
    </section>
  )
}
