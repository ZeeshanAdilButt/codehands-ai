/** One run: what it did as a list with time bars, and beside it the details of the chosen row. */
import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { GET, POST, PUT, useGet, Hosted } from '../api'
import { Canvas, type Graph, type GNode } from '../Canvas'
import { Notice, PageHead, Spinner, Tabs, toast, useDialog } from '../ui'
import { Confirm, EmptyState, ErrorState, Skeleton, StatusPill, Tag, ago, dur, exact, num, plural, short, usd, useNarrow, useQuery } from '../operate-ui'
import { RunDocuments } from '../DocumentView'
import { PracticeNotice } from '../PracticeNotice'
import { answerName, onPlan } from '../RunWith'
import { envOfLabel } from '../practice'
import { findSpan, firstSpan, openFor, walk, withChildren, type Span, type Trace } from '../waterfall'
import { BoxPane, CallPane, ItemPane, LoopPane, PausePane, RunPane, type Ctx, type RunSummary } from './RunPanes'
import { Waterfall } from './RunWaterfall'

type View = 'steps' | 'flow' | 'replays'
const CALLS = ['model', 'tool', 'database', 'http']

export function RunDetail({ id }: { id: string }) {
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
  const g = useGet<{ graph: Graph; ir: any }>(wf ? `/v1/workflows/${wf}/graph?bundle=${run.data!.run.bundleId}` : null)
  const [view, setView] = useState<View>('steps')
  const [naming, setNaming] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const [pages, setPages] = useState<{ parent: string; children: Span[] }[]>([])
  const detail = useRef<HTMLDivElement>(null)

  const meta = useMemo(() => Object.fromEntries((g.data?.graph.nodes ?? []).map((n) => [n.id, n])) as Record<string, GNode>, [g.data])
  const label = useMemo(() => (n: string) => meta[n]?.label ?? n, [meta])
  const trace = useMemo(() => loaded.data && { ...loaded.data, root: pages.reduce((r, p) => withChildren(r, p.parent, p.children), loaded.data.root) }, [loaded.data, pages])

  // ---- which row is chosen: the address says it, else what failed, what waits, or the run ----
  const box = Q.get('box')
  const visit = Number(Q.get('visit')) || undefined
  const spanId = Q.get('span')
  const chosen = useMemo(() => {
    if (!trace) return undefined
    const hit = spanId ? findSpan(trace.root, (s) => s.id === spanId) : box ? findSpan(trace.root, (s) => (s.kind === 'box' || s.kind === 'loop') && s.node === box && (!visit || s.visit === visit)) : undefined
    if (hit) return hit
    if (box) return { parents: [] as Span[] } // a box the trace had no room for: its own data is still there
    const first = firstSpan(trace.root)
    return findSpan(trace.root, (s) => s === first)!
  }, [trace, spanId, box, visit])
  const span = chosen && 'span' in chosen ? chosen.span : undefined
  const way = openFor(chosen?.parents ?? []).join(' ')
  // the rows above the chosen one open once, so that a person can fold them again
  useEffect(() => { if (way) setOpen((o) => new Set([...o, ...way.split(' ')])) }, [way])

  if (run.error && !run.data) return <><PageHead title="Run" /><ErrorState what="the run" error={run.error} retry={run.reload} /></>
  if (!run.data) return <><PageHead title="Run" sub="Loading" /><Skeleton rows={8} label="Loading the run" /></>
  const d = run.data
  const r = d.run
  const root = trace?.root
  const waiting = d.reviews.find((x) => x.status === 'asked')
  const failed = root && r.status === 'failed' ? firstSpan(root) : undefined
  const failedBox = failed?.kind === 'box' ? failed : undefined
  const modelBox = root && findSpan(root, (s) => s.kind === 'box' && !!s.model)?.span
  const rerunBox = modelBox ?? root?.children.filter((s) => s.kind === 'box').slice(0, 2).at(-1)

  const select = (s: Span, tab?: string) => {
    setView('steps')
    if (s.kind === 'box') Q.set({ box: s.node, visit: (s.visit ?? 1) > 1 ? String(s.visit) : undefined, span: undefined, tab })
    else Q.set({ span: s.id, box: undefined, visit: undefined, tab: undefined })
    // under the list on a phone: show it
    if (narrow) setTimeout(() => detail.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 60)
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
  const ctx: Ctx | undefined = trace && { run: d, trace, meta, label, select, every: tracePace }
  const t = trace?.totals

  return (
    <>
      <PageHead title={<><a href="#/runs" className="muted" style={{ textDecoration: 'none' }}>Runs</a> / <span className="op-mono">{short(id)}</span></>} sub={<>{r.workflow}{r.customer ? ` for ${r.customer}` : ''} · started {exact(r.startedAt ?? r.createdAt)}</>}>
        <StatusPill status={r.status} />
        {(live || r.status === 'waiting') && <button className="sm" onClick={() => setCancelling(true)}>Cancel the run</button>}
        {r.status === 'finished' && r.mode !== 'replay' && <button className="sm" onClick={() => setNaming(true)}>Save as a test case</button>}
        {!hosted && !live && rerunBox && <button className="sm pri" onClick={() => select(rerunBox, 'rerun')}>Rerun from a box</button>}
      </PageHead>

      {r.status === 'failed' && (
        <div className="notice bad op-stack" role="alert">
          <b>This run failed{failedBox ? ` at the box ${label(failedBox.name)}` : ''}{failedBox && (failedBox.attempt ?? 1) > 1 ? ` after ${plural(failedBox.attempt!, 'try', 'tries')}` : ''}.</b>
          <span className="op-wrap">{r.error ?? failedBox?.error ?? 'No reason was recorded.'}</span>
          {failedBox && <span className="row"><button className="sm" onClick={() => select(failedBox)}>Show that box</button>{!hosted && <button className="sm" onClick={() => select(failedBox, 'rerun')}>Rerun from there</button>}</span>}
        </div>
      )}
      {waiting && <Notice tone="warn"><b>Waiting for a person at {label(waiting.nodeId ?? '')}.</b> {waiting.question} Asked {ago(waiting.askedAt)}. <a href={`#/review/${waiting.id}`}>Answer it in the review queue</a>.</Notice>}
      {r.parentRunId && <Notice>Made from <a href={`#/runs/${r.parentRunId}`}>run {short(r.parentRunId)}</a> by a replay or a rerun. Boxes before the changed one answered from that run's record. {span?.kind !== 'run' && root && <button className="sm" onClick={() => select(root)}>Compare the results</button>}</Notice>}

      <dl className="rp-numbers" aria-label="This run in numbers">
        <div><dt>{live ? 'Going for' : 'Worked'}</dt><dd>{root ? dur(root.workMs) : '-'}</dd></div>
        {t && t.waitMs > 0 && <div><dt>{t.personMs > 0 && t.personMs >= t.waitMs * 0.9 ? 'Waited for a person' : 'Waited'}</dt><dd>{dur(t.waitMs)}</dd></div>}
        <div><dt>Cost</dt><dd title={`${num(r.tokens)} tokens`}>{usd(r.costUsd)}{r.tokens > 0 && <span className="muted small"> {num(r.tokens)} tokens</span>}{r.costUsd === 0 && r.answeredBy.some(onPlan) && <span className="muted small"> on your plan</span>}</dd></div>
        {r.answeredBy.length > 0 && <div><dt>Answered by</dt><dd>{r.answeredBy.map(answerName).join(', ')}</dd></div>}
        {t && <div><dt>Boxes</dt><dd>{num(t.boxes)}</dd></div>}
        {t && t.retries > 0 && <div><dt>Tried again</dt><dd>{plural(t.retries, 'time')}</dd></div>}
        <div><dt>Started by</dt><dd>{r.trigger ?? 'unknown'}</dd></div>
        {r.bundleId && <div><dt>Version</dt><dd><a href={`#/deployments/${r.workflow}`}>{short(r.bundleId)}</a></dd></div>}
      </dl>

      <Tabs label="Run details" value={view} onChange={setView} tabs={[['steps', 'Steps'], ['flow', 'Flow'], ['replays', `Replays (${d.replays.length})`]]} />

      {view === 'steps' && (!trace || !ctx || !root ? (loaded.error ? <ErrorState what="the steps of this run" error={loaded.error} retry={loaded.reload} /> : <Skeleton rows={8} label="Loading the steps" />) : (
        <>
          {(trace.shown < trace.totals.spans || trace.callsLeftOut > 0) && <p className="small muted">This is a long run: {num(trace.shown)} of its {num(trace.totals.spans)} steps are loaded, with everything that failed and the slowest path. Opening a step loads what is inside it.{trace.callsLeftOut > 0 ? ` Its oldest ${num(trace.callsLeftOut)} calls are only in the details of their boxes.` : ''}</p>}
          <div className="rp-split">
            <div className="rp-side">
              <Waterfall trace={trace} selected={span?.id ?? ''} onSelect={(s) => select(s)} label={label} kindOf={(n) => meta[n]?.kind} open={open} setOpen={setOpen} onMore={more} />
              <NotRun graph={g.data?.graph} root={root} status={r.status} />
            </div>
            <section className="card rp-detail" aria-label="Details of the chosen step" ref={detail}>
              <RunDocuments runId={id}><Detail key={span?.id ?? `${box}:${visit}`} ctx={ctx} span={span} parents={chosen?.parents ?? []} box={box} visit={visit ?? 1} tab={Q.get('tab')} onTab={(x) => Q.set({ tab: x })}>
                {!live && <RunVerdict id={id} />}
              </Detail></RunDocuments>
            </section>
          </div>
        </>
      ))}
      {view === 'flow' && <Flow graph={g} root={root} selected={box || null} onSelect={(n) => { const hit = root && findSpan(root, (s) => (s.kind === 'box' || s.kind === 'loop') && s.node === n); if (hit) select(hit.span); else { setView('steps'); Q.set({ box: n, span: undefined, visit: undefined, tab: undefined }) } }} />}
      {view === 'replays' && <ReplaysTab run={d} />}
      {r.bundleId && r.mode !== 'replay' && <PracticeNotice workflow={r.workflow} bundle={r.bundleId} env={envOfLabel(r.label)} />}

      {naming && <NameCaseDialog id={id} suggested={`${r.workflow} ${short(id)}`} onClose={() => setNaming(false)} />}
      {cancelling && (
        <Confirm title="Cancel this run?" confirm="Cancel the run" danger busy={busy} onConfirm={cancel} onCancel={() => setCancelling(false)}>
          <p>The run stops where it is and any question waiting for a person is closed. Boxes that already ran are kept in the record. A cancelled run cannot be resumed.</p>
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

function NotRun({ graph, root, status }: { graph?: Graph; root: Span; status: string }) {
  const ran = new Set<string>()
  walk(root, (s) => { if (s.node) ran.add(s.node) })
  const left = (graph?.nodes ?? []).filter((n) => !ran.has(n.id))
  if (!left.length || status === 'finished' || ran.size === 0) return null
  return <p className="small muted">Did not run{['failed', 'cancelled'].includes(status) ? '' : ' yet'}: {left.map((n) => n.label).join(', ')}.</p>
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
    <div className="op-flow" aria-label="The workflow with the status of each box">
      {g.data ? <Canvas graph={g.data.graph} statuses={statuses} notes={notes} selected={selected} onSelect={onSelect} /> : g.error ? <ErrorState what="the workflow picture" error={g.error} retry={g.reload} /> : <Skeleton rows={6} label="Loading the workflow" />}
      <p className="small muted">Click a box to see what happened in it. Boxes with no status did not run.</p>
    </div>
  )
}

function ReplaysTab({ run }: { run: RunSummary }) {
  return (
    <section className="card flush">
      {run.replays.length === 0 ? <EmptyState title="Nothing has been made from this run">Use Rerun from a box to try another model or prompt on this run. Each attempt shows up here with its cost, and you can compare its result with this one.</EmptyState> : (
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
      <div className="row">
        <b>Was this run good?</b>
        <button className="sm" disabled={!!busy} onClick={() => save('pass')}>{busy === 'pass' ? <Spinner /> : 'Pass'}</button>
        <button className="sm" disabled={!!busy} onClick={() => save('fail')}>{busy === 'fail' ? <Spinner /> : 'Fail'}</button>
        <input type="text" className="grow" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional note" aria-label="Note" />
        {now && <Tag tone={now === 'pass' ? 'g' : 'w'}>Saved: {now}</Tag>}
      </div>
      <span className="small muted">Your answer is kept and used when judges are checked against human opinion.</span>
    </section>
  )
}
