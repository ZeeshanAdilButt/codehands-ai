import { useContext, useEffect, useMemo, useState } from 'react'
import { ApiError, POST, PUT, go, useGet, Hosted } from '../api'
import { Canvas, type Graph, type GNode } from '../Canvas'
import { KIND_LABEL, KindIcon, Notice, PageHead, Spinner, Tabs, confirmDialog, toast, useDialog } from '../ui'
import { Async, ChangeList, Code, Confirm, EmptyState, ErrorState, Meter, Skeleton, Stat, StatusPill, Tag, TextDiff, ago, diffJson, dur, exact, num, plural, short, usd, useQuery } from '../operate-ui'
import { PracticeNotice } from '../PracticeNotice'
import { envOfLabel } from '../practice'
import { ModelPolicyEditor, modelsUsedInSpec, type ModelSpecUI } from './ModelPolicyEditor'

interface NodeRow {
  nodeId: string; visit: number; attempt: number; status: string; input: unknown; output: unknown; error: string | null; port: string | null
  startedAt: string | null; finishedAt: string | null; ms: number | null; model: string | null; promptVersions: string[] | null; tokensIn: number; tokensOut: number; cachedTokens: number; cacheWriteTokens: number; costUsd: number
}
interface EventRow { seq: number; type: string; nodeId: string | null; ts: string; data: any }
interface RunView {
  run: { id: string; workflow: string; bundleId: string | null; status: string; mode: string; label: string; parentRunId: string | null; trigger: string | null; customer: string | null; input: unknown; output: unknown; error: string | null; costUsd: number; tokens: number; steps: number; createdAt: string; startedAt: string | null; finishedAt: string | null }
  nodes: NodeRow[]
  reviews: { id: string; nodeId: string; status: string; question: string; data: unknown; answer: any; answeredBy: string | null; askedAt: string; answeredAt: string | null }[]
  events: EventRow[]
  /** All the events of the run; the page gets only the newest ones. */
  eventsTotal?: number
  prompts: { id: string; key: string; version: number; text: string }[]
  replays: { id: string; status: string; mode: string; costUsd: number; createdAt: string }[]
}

const EVENT_WORDS: Record<string, string> = {
  'run.requested': 'Run created', 'run.started': 'Run started', 'run.waiting': 'Paused for a person', 'run.resumed': 'Run continued', 'run.finished': 'Run finished', 'run.failed': 'Run failed', 'run.cancelled': 'Run cancelled',
  'node.started': 'Box started', 'node.finished': 'Box finished', 'node.failed': 'Box failed', 'node.retried': 'Box tried again', 'node.retry_scheduled': 'Box will try again later', 'run.retry_scheduled': 'Run paused until the next try', 'call.model': 'Model call', 'call.tool': 'Tool call', 'call.connection': 'Database query', 'call.http': 'Web request',
  'review.asked': 'Asked a person', 'review.answered': 'A person answered', 'review.changed': 'A person changed the data', 'memory.used': 'Memories added to a prompt', 'budget.exceeded': 'Budget passed', 'policy.blocked': 'A rule blocked an action', 'runner.event': 'Progress from a local runner',
}

type Tab = 'timeline' | 'flow' | 'data' | 'events' | 'replays'

export function RunDetail({ id }: { id: string }) {
  const hosted = useContext(Hosted)
  const Q = useQuery()
  const [pace, setPace] = useState<number | undefined>(1500)
  const run = useGet<RunView>(`/v1/runs/${id}`, { every: pace })
  const status = run.data?.run.status
  useEffect(() => { if (status) setPace(['queued', 'running'].includes(status) ? 1500 : status === 'waiting' ? 5000 : undefined) }, [status])
  const wf = run.data?.run.workflow
  const g = useGet<{ graph: Graph; ir: any }>(wf ? `/v1/workflows/${wf}/graph?bundle=${run.data!.run.bundleId}` : null)
  const parent = useGet<RunView>(run.data?.run.parentRunId ? `/v1/runs/${run.data.run.parentRunId}` : null)
  const [tab, setTab] = useState<Tab>('timeline')
  const [naming, setNaming] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [busy, setBusy] = useState(false)
  const openBox = Q.get('box')
  const openTab = (Q.get('tab') || '') as string

  const meta = useMemo(() => Object.fromEntries((g.data?.graph.nodes ?? []).map((n) => [n.id, n])) as Record<string, GNode>, [g.data])
  const statuses = useMemo(() => {
    const m: Record<string, string> = {}
    for (const n of run.data?.nodes ?? []) m[n.nodeId] = n.status
    for (const r of run.data?.reviews ?? []) if (r.status === 'asked') m[r.nodeId] = 'waiting'
    return m
  }, [run.data])
  const notes = useMemo(() => {
    const m: Record<string, string> = {}
    for (const n of run.data?.nodes ?? []) m[n.nodeId] = `${dur(n.ms)}${n.costUsd ? ` · ${usd(n.costUsd)}` : ''}${n.attempt > 1 ? ` · try ${n.attempt}` : ''}`
    return m
  }, [run.data])

  if (run.error && !run.data) return <><PageHead title="Run" /><ErrorState what="the run" error={run.error} retry={run.reload} /></>
  if (!run.data) return <><PageHead title="Run" sub="Loading" /><Skeleton rows={8} label="Loading the run" /></>
  const d = run.data
  const r = d.run
  const live = ['queued', 'running'].includes(r.status)
  const waiting = d.reviews.find((x) => x.status === 'asked')
  const failedNode = [...d.nodes].reverse().find((n) => n.status === 'failed')
  const label = (n: string) => meta[n]?.label ?? n
  const total = r.startedAt ? new Date(r.finishedAt ?? Date.now()).getTime() - new Date(r.startedAt).getTime() : null
  const retries = d.nodes.reduce((a, n) => a + Math.max(0, n.attempt - 1), 0)
  const tokensIn = d.nodes.reduce((a, n) => a + n.tokensIn, 0)
  const tokensOut = d.nodes.reduce((a, n) => a + n.tokensOut, 0)
  const ran = new Set(d.nodes.map((n) => n.nodeId))
  const totalBoxes = g.data?.graph.nodes.length

  const select = (nodeId: string, sub?: string) => { setTab('timeline'); Q.set({ box: nodeId, tab: sub }) }
  const cancel = async () => {
    setBusy(true)
    try { await POST(`/v1/runs/${id}/cancel`); toast('Run cancelled.'); setCancelling(false); run.reload() } catch (e) { toast((e as Error).message, true) } finally { setBusy(false) }
  }
  const firstRerunBox = d.nodes.find((n) => n.promptVersions?.length) ?? d.nodes.find((n) => n.model) ?? d.nodes[1] ?? d.nodes[0]

  return (
    <>
      <PageHead title={<><a href="#/runs" className="muted" style={{ textDecoration: 'none' }}>Runs</a> / <span className="op-mono">{short(id)}</span></>} sub={<>{r.workflow}{r.customer ? ` for ${r.customer}` : ''} · started {exact(r.startedAt ?? r.createdAt)}</>}>
        <StatusPill status={r.status} />
        {(live || r.status === 'waiting') && <button className="sm" onClick={() => setCancelling(true)}>Cancel the run</button>}
        {r.status === 'finished' && r.mode !== 'replay' && <button className="sm" onClick={() => setNaming(true)}>Save as a test case</button>}
        {!hosted && !live && firstRerunBox && <button className="sm pri" onClick={() => select(firstRerunBox.nodeId, 'rerun')}>Rerun from a box</button>}
      </PageHead>

      {r.status === 'failed' && (
        <div className="notice bad op-stack" role="alert">
          <b>This run failed{failedNode ? ` at the box ${label(failedNode.nodeId)}` : ''}{failedNode && failedNode.attempt > 1 ? ` after ${plural(failedNode.attempt, 'try', 'tries')}` : ''}.</b>
          <span className="op-wrap">{r.error ?? failedNode?.error ?? 'No reason was recorded.'}</span>
          <span className="row">{failedNode && <button className="sm" onClick={() => select(failedNode.nodeId)}>Show that box</button>}{!hosted && failedNode && <button className="sm" onClick={() => select(failedNode.nodeId, 'rerun')}>Rerun from there</button>}</span>
        </div>
      )}
      {waiting && <Notice tone="warn"><b>Waiting for a person at {label(waiting.nodeId)}.</b> {waiting.question} Asked {ago(waiting.askedAt)}. <a href="#/review">Open the review queue</a>.</Notice>}
      {r.parentRunId && <Notice>This run was made from <a href={`#/runs/${r.parentRunId}`}>run {short(r.parentRunId)}</a> by a replay or a rerun. Boxes before the changed one answered from that run's record. <button className="sm" onClick={() => setTab('data')}>Compare the results</button></Notice>}

      {!live && <RunVerdict id={id} />}
      {r.bundleId && r.mode !== 'replay' && <PracticeNotice workflow={r.workflow} bundle={r.bundleId} env={envOfLabel(r.label)} />}
      <div className="op-stats" aria-label="This run in numbers">
        <Stat label="Took" value={dur(total)} sub={live ? 'still going' : r.finishedAt ? `finished ${ago(r.finishedAt)}` : undefined} />
        <Stat label="Cost" value={usd(r.costUsd)} sub={`${num(r.tokens)} tokens`} />
        <Stat label="Boxes that ran" value={totalBoxes ? `${ran.size} of ${totalBoxes}` : String(ran.size)} sub={d.nodes.length > ran.size ? `${d.nodes.length} visits` : undefined} />
        <Stat label="Retries" value={String(retries)} tone={retries ? 'w' : undefined} sub={retries ? 'A try failed and the box ran again' : 'No box needed a second try'} />
        <Stat label="Started by" value={r.trigger ?? 'unknown'} sub={r.bundleId ? <a href={`#/deployments/${r.workflow}`}>Deployment {short(r.bundleId)}</a> : undefined} />
      </div>

      <Tabs label="Run details" value={tab} onChange={setTab} tabs={[['timeline', 'Timeline'], ['flow', 'Flow'], ['data', 'Input and result'], ['events', `Events (${d.eventsTotal ?? d.events.length})`], ['replays', `Replays (${d.replays.length})`]]} />

      {tab === 'timeline' && (
        <section className="card flush" aria-label="Boxes of this run">
          {d.nodes.length === 0 ? <EmptyState title="No box has run yet">{live ? 'The run is queued or just starting. This page updates by itself.' : 'The run stopped before its first box.'}</EmptyState> : (
            <ol className="op-steps">
              {d.nodes.map((n, i) => (
                <Step key={`${n.nodeId}#${n.visit}`} n={n} index={i + 1} run={d} meta={meta[n.nodeId]} total={total} open={openBox === n.nodeId && (n.visit === Math.min(...d.nodes.filter((x) => x.nodeId === n.nodeId).map((x) => x.visit)))}
                  onToggle={(o) => Q.set({ box: o ? n.nodeId : undefined, tab: undefined })} initialTab={openTab} />
              ))}
            </ol>
          )}
          {g.data && g.data.graph.nodes.some((n) => !ran.has(n.id)) && d.nodes.length > 0 && !['finished'].includes(r.status) && (
            <p className="small muted" style={{ padding: 'var(--s3) var(--s4) var(--s4)' }}>Did not run: {g.data.graph.nodes.filter((n) => !ran.has(n.id)).map((n) => n.label).join(', ')}.</p>
          )}
        </section>
      )}

      {tab === 'flow' && (
        <div className="op-flow" aria-label="The workflow with the status of each box">
          {g.data ? <Canvas graph={g.data.graph} statuses={statuses} notes={notes} selected={openBox || null} onSelect={(n) => select(n)} /> : g.error ? <ErrorState what="the workflow picture" error={g.error} retry={g.reload} /> : <Skeleton rows={6} label="Loading the workflow" />}
          <p className="small muted">Click a box to see what happened in it. Boxes with no status did not run.</p>
        </div>
      )}

      {tab === 'data' && <DataTab run={d} parent={parent.data} />}
      {tab === 'events' && (d.eventsTotal ?? 0) > d.events.length && <Notice>Showing the latest {num(d.events.length)} of {num(d.eventsTotal!)} events. Boxes from early in the run may show no calls.</Notice>}
      {tab === 'events' && <EventsTab events={d.events} start={r.startedAt ?? r.createdAt} label={label} />}
      {tab === 'replays' && <ReplaysTab run={d} />}

      {naming && <NameCaseDialog id={id} suggested={`${r.workflow} ${short(id)}`} onClose={() => setNaming(false)} />}
      {cancelling && (
        <Confirm title="Cancel this run?" confirm="Cancel the run" danger busy={busy} onConfirm={cancel} onCancel={() => setCancelling(false)}>
          <p>The run stops where it is and any question waiting for a person is closed. Boxes that already ran are kept in the record. A cancelled run cannot be resumed.</p>
        </Confirm>
      )}
    </>
  )
}

// ---- one box of the timeline -----------------------------------------------------------------------------------

type BoxTab = 'changed' | 'input' | 'output' | 'prompt' | 'calls' | 'rerun'

function Step({ n, index, run, meta, total, open, onToggle, initialTab }: { n: NodeRow; index: number; run: RunView; meta?: GNode; total: number | null; open: boolean; onToggle: (open: boolean) => void; initialTab: string }) {
  const start = run.run.startedAt ?? run.run.createdAt
  const left = total && n.startedAt ? Math.max(0, ((new Date(n.startedAt).getTime() - new Date(start).getTime()) / total) * 100) : 0
  const width = total && n.ms ? Math.max(1.5, Math.min(100 - left, (n.ms / total) * 100)) : 1.5
  const bad = n.status === 'failed'
  const id = `step-${n.nodeId}-${n.visit}`
  return (
    <li className="op-step" data-s={n.status} data-open={open}>
      <h3 className="op-step-head">
        <button aria-expanded={open} aria-controls={`${id}-body`} onClick={() => onToggle(!open)} id={id}>
          <span className="op-step-n" aria-hidden="true">{index}</span>
          <span className="op-step-name">{meta && <KindIcon kind={meta.kind} />}<b className="op-wrap">{meta?.label ?? n.nodeId}</b>{n.visit > 1 && <span className="muted small"> visit {n.visit}</span>}</span>
          <span className="op-step-state"><StatusPill status={n.status} />{n.port && n.port !== 'default' && <Tag>exit: {n.port}</Tag>}{n.attempt > 1 && <Tag tone="w">try {n.attempt}</Tag>}</span>
          <span className="op-track" aria-hidden="true"><span style={{ left: `${left}%`, width: `${width}%` }} data-bad={bad} /></span>
          <span className="op-step-num op-num">{dur(n.ms)}</span>
          <span className="op-step-num op-num">{n.costUsd ? usd(n.costUsd) : ''}</span>
        </button>
      </h3>
      {open && <div className="op-step-body" id={`${id}-body`} role="region" aria-labelledby={id}><BoxDetail n={n} run={run} meta={meta} initialTab={initialTab} /></div>}
    </li>
  )
}

function BoxDetail({ n, run, meta, initialTab }: { n: NodeRow; run: RunView; meta?: GNode; initialTab: string }) {
  const hosted = useContext(Hosted)
  const calls = run.events.filter((e) => e.type.startsWith('call.') && e.nodeId === n.nodeId && (e.data?.visit ?? n.visit) === n.visit)
  const tries = run.events.filter((e) => e.type === 'node.retried' && e.nodeId === n.nodeId && (e.data?.visit ?? n.visit) === n.visit)
  // a box with retry_for that is waiting for its next round
  const next = n.status === 'retrying' ? run.events.filter((e) => e.type === 'node.retry_scheduled' && e.nodeId === n.nodeId && e.data?.visit === n.visit).at(-1) : undefined
  // boxes whose code is in the client folder can keep this visit as a real test case
  const caseBoxes = useGet<{ client: string | null; boxes: string[] }>(hosted ? null : `/api/runs/${run.run.id}/case-boxes`)
  const modelCalls = calls.filter((e) => e.type === 'call.model')
  const prompts = (n.promptVersions ?? []).map((v) => run.prompts.find((p) => p.id === v)).filter(Boolean) as RunView['prompts']
  const tabs: [BoxTab, string][] = [['changed', 'What changed'], ['input', 'Input'], ['output', 'Output']]
  if (prompts.length || modelCalls.length) tabs.push(['prompt', 'Prompt'])
  if (calls.length) tabs.push(['calls', `Calls (${calls.length})`])
  if (!hosted && run.run.status !== 'queued' && run.run.status !== 'running') tabs.push(['rerun', 'Rerun from here'])
  const [tab, setTab] = useState<BoxTab>((tabs.find((t) => t[0] === initialTab)?.[0]) ?? (n.status === 'failed' ? 'output' : 'changed'))
  const changes = useMemo(() => diffJson(n.input, n.output), [n.input, n.output])
  return (
    <div className="col">
      <dl className="op-kv">
        {meta && <><dt>Kind</dt><dd>{KIND_LABEL[meta.kind] ?? meta.kind}{meta.use ? <> · <code>{meta.use}</code></> : null}</dd></>}
        <dt>Time</dt><dd>{dur(n.ms)}{n.startedAt ? <span className="muted"> · started {exact(n.startedAt)}</span> : null}</dd>
        {n.model && <><dt>Model</dt><dd>{n.model}</dd></>}
        {(n.tokensIn > 0 || n.tokensOut > 0) && <><dt>Tokens</dt><dd>{num(n.tokensIn)} in, {num(n.tokensOut)} out{n.cachedTokens > 0 && <span className="muted"> · {num(n.cachedTokens)} read from cache</span>}{n.cacheWriteTokens > 0 && <span className="muted"> · {num(n.cacheWriteTokens)} written to it</span>}</dd></>}
        {n.costUsd > 0 && <><dt>Cost</dt><dd>{usd(n.costUsd)}</dd></>}
        {prompts.length > 0 && <><dt>Prompt version</dt><dd>{prompts.map((p) => `${p.key} v${p.version}`).join(', ')}</dd></>}
        <dt>Tries</dt><dd>{n.attempt}{n.attempt > 1 ? ' (the earlier tries failed)' : ''}</dd>
        {next && <><dt>Next try</dt><dd>{exact(next.data.at)} <span className="muted">· keeps trying until {exact(next.data.until)} (retry_for)</span></dd></>}
      </dl>
      {n.status === 'ok' && caseBoxes.data?.boxes.includes(n.nodeId) && <KeepBoxCase runId={run.run.id} n={n} />}
      {n.error && <div className="notice bad op-wrap" role="alert">{n.error}</div>}
      {tries.length > 0 && (
        <details>
          <summary className="small"><b>{plural(tries.length, 'earlier try', 'earlier tries')}</b> failed before this result</summary>
          <ul className="small" style={{ margin: 'var(--s2) 0 0', paddingLeft: 'var(--s4)' }}>{tries.map((t) => <li key={t.seq} className="op-wrap">Try {t.data?.attempt ?? '?'}: {String(t.data?.error ?? 'failed')}</li>)}</ul>
        </details>
      )}
      <Tabs label="Details of this box" value={tab} onChange={setTab} tabs={tabs} />
      {tab === 'changed' && <><p className="small muted">How the box's result differs from what it was given.</p><ChangeList changes={changes} before="Input" after="Output" empty={n.status === 'failed' ? 'The box failed, so it produced nothing to compare.' : 'The box changed nothing.'} /></>}
      {tab === 'input' && <Code value={n.input ?? null} label="What the box was given" />}
      {tab === 'output' && (n.output === null || n.output === undefined ? <p className="muted small">{n.status === 'failed' ? 'The box failed before it produced a result.' : 'The box produced no output.'}</p> : <Code value={n.output} label="What the box produced" />)}
      {tab === 'prompt' && (
        <div className="col">
          {prompts.map((p) => <div key={p.id} className="col" style={{ gap: 'var(--s1)' }}><span className="small muted">Prompt <b>{p.key}</b>, version {p.version}, as stored (the {'{{words}}'} are filled in at run time)</span><Code value={p.text} label={`${p.key} version ${p.version}`} /></div>)}
          {modelCalls.map((c, i) => (
            <div key={c.seq} className="col" style={{ gap: 'var(--s1)' }}>
              <span className="small muted">The exact text sent to <b>{String(c.data?.name ?? 'the model')}</b>{modelCalls.length > 1 ? ` (call ${i + 1})` : ''}{c.data?.replayed ? ', answered from the record' : ''}</span>
              <Code value={[c.data?.input?.system ? `System:\n${c.data.input.system}` : '', c.data?.input?.prompt ? `Prompt:\n${c.data.input.prompt}` : ''].filter(Boolean).join('\n\n') || c.data?.input} label="Text sent" />
              <Code value={c.data?.output ?? null} label="What the model answered" max={200} />
            </div>
          ))}
          {!prompts.length && !modelCalls.length && <p className="muted small">This box does not use a prompt.</p>}
        </div>
      )}
      {tab === 'calls' && (
        <ul className="op-calls" aria-label="Outside calls of this box">
          {calls.map((c) => (
            <li key={c.seq}>
              <span><b>{EVENT_WORDS[c.type] ?? c.type}</b> <span className="muted">{String(c.data?.name ?? '')}</span></span>
              <span className="small muted op-num">{dur(c.data?.ms)}{c.data?.costUsd ? ` · ${usd(c.data.costUsd)}` : ''}{c.data?.replayed ? ' · from the record' : ''}{c.data?.error ? ` · error: ${c.data.error}` : ''}</span>
              {/* the gateway waited out a busy provider, or fell back to another model: say so, it explains the time */}
              {(c.data?.output?.providerRetries?.length > 0 || c.data?.output?.fallbackReason) && (
                <div className="small op-wrap col" style={{ gap: 2, flexBasis: '100%' }}>
                  {(c.data.output.providerRetries ?? []).map((r: string, i: number) => <span key={i}>Provider busy, waited and tried again: {r}</span>)}
                  {c.data.output.fallbackReason && <span>Fell back from {c.data.output.requestedModel} to {c.data.output.model}: {c.data.output.fallbackReason}</span>}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {tab === 'rerun' && <RerunBox key={n.nodeId} runId={run.run.id} workflow={run.run.workflow} nodeId={n.nodeId} label={meta?.label ?? n.nodeId} />}
    </div>
  )
}

// ---- rerun from a box --------------------------------------------------------------------------------------------

interface Estimate { from: string; skipped: number; boxes: { nodeId: string; model: string | null; tokensIn: number; tokensOut: number; usd: number; beforeUsd: number }[]; estimateUsd: number; beforeUsd: number; real: boolean; note: string | null }

/**
 * Rerun from one box with another model, another prompt, or both. The boxes before it answer from the record, so nothing outside
 * is called or written; a model that is not a stand-in is really called. The cost is estimated first and the effect is spelled out
 * before anything starts.
 */
function RerunBox({ runId, workflow, nodeId, label }: { runId: string; workflow: string; nodeId: string; label: string }) {
  const b = useGet<{ model: string | null; prompts: { key: string; version: number; text: string }[]; models: string[] }>(`/api/runs/${runId}/box/${nodeId}`)
  const [model, setModel] = useState<ModelSpecUI | undefined>(undefined)
  const [pickKey, setPickKey] = useState('')
  const [text, setText] = useState<string>()
  const [est, setEst] = useState<Estimate>()
  const [estErr, setEstErr] = useState<string>()
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    setEst(undefined)
    setEstErr(undefined)
    let alive = true
    POST<Estimate>(`/api/runs/${runId}/rerun-box/estimate`, { nodeId, ...(model ? { model } : {}) }).then((e) => alive && setEst(e), (e) => alive && setEstErr((e as Error).message))
    return () => { alive = false }
  }, [runId, nodeId, model])
  if (b.error && !b.data) return <ErrorState what="this box" error={b.error} retry={b.reload} />
  if (!b.data) return <Skeleton rows={4} />
  const d = b.data
  const key = pickKey || d.prompts[0]?.key || ''
  const used = d.prompts.find((p) => p.key === key)?.text ?? ''
  const changedPrompt = text !== undefined && text !== used
  const nothing = !model && !changedPrompt
  const modelNames = modelsUsedInSpec(model)
  const hasRealModel = modelNames.some((m) => !m.startsWith('fake'))
  const modelLabel = !model ? '' : typeof model === 'string' ? model : `${model.strategy} (${modelNames.join(', ')})`
  const go2 = async () => {
    setBusy(true)
    try {
      const r = await POST(`/api/runs/${runId}/rerun-box`, { nodeId, ...(model ? { model } : {}), ...(changedPrompt ? { promptKey: key, promptText: text } : {}) })
      toast(`The rerun finished as ${r.status}.`)
      go(`/runs/${r.runId}`)
    } catch (e) {
      toast((e as Error).message, true)
      setConfirming(false)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="col" aria-label="Rerun from this box">
      <p className="small muted">Play this run again from <b>{label}</b> with a change. Boxes before it answer from the record, so nothing outside is called and nothing is written. The result is a new run; this one stays as it is.</p>
      <ModelPolicyEditor value={model} models={d.models} onChange={setModel} allowKeepSame keepLabel={`Same as before${d.model ? ` (${d.model})` : ''}`} />
      {d.prompts.length > 0 ? (
        <>
          {[...new Set(d.prompts.map((p) => p.key))].length > 1 && <label className="field">Prompt<select value={key} onChange={(e) => { setPickKey(e.target.value); setText(undefined) }}>{[...new Set(d.prompts.map((p) => p.key))].map((k) => <option key={k}>{k}</option>)}</select></label>}
          <label className="field">Prompt text, as this run used it. Change it to try your own wording.<textarea className="mono" rows={8} value={text ?? used} onChange={(e) => setText(e.target.value)} /></label>
          {changedPrompt && <div className="col" style={{ gap: 'var(--s1)' }}><span className="small muted">Your change</span><TextDiff a={used} b={text ?? ''} /><button className="sm" style={{ alignSelf: 'flex-start' }} onClick={() => setText(undefined)}>Undo my change</button></div>}
        </>
      ) : <p className="small muted">This box does not use a prompt, so only the model can change.</p>}
      <div className="op-estimate" role="status" aria-live="polite">
        {estErr ? <span className="small">Could not estimate the cost: {estErr}</span> : !est ? <span className="small muted"><Spinner /> Working out the cost</span> : (
          <>
            <b>Estimated cost {usd(est.estimateUsd)}</b>
            <span className="small muted"> for {plural(est.boxes.length, 'box', 'boxes')} ({est.boxes.map((x) => x.nodeId).join(', ')}). The same boxes cost {usd(est.beforeUsd)} in this run.{est.skipped ? ` ${plural(est.skipped, 'box', 'boxes')} before it answer${est.skipped === 1 ? 's' : ''} from the record and cost nothing.` : ''}</span>
            {est.note && <span className="small muted"> {est.note}</span>}
          </>
        )}
      </div>
      {hasRealModel && <Notice tone="warn">{modelLabel} uses a real model. The rerun calls it and you pay what it costs.</Notice>}
      <div className="row"><button className="pri" disabled={nothing || busy} onClick={() => setConfirming(true)}>Rerun from {label}</button>{nothing && <span className="small muted">Pick another model or change the prompt first.</span>}</div>
      {confirming && (
        <Confirm title={`Rerun ${workflow} from ${label}?`} confirm="Start the rerun" busy={busy} onConfirm={go2} onCancel={() => setConfirming(false)}>
          <ul className="small" style={{ margin: 0, paddingLeft: 'var(--s4)' }}>
            <li>A new run is created. Run {short(runId)} is not changed.</li>
            <li>{est?.skipped ? `${plural(est.skipped, 'box', 'boxes')} before ${label} answer from the record.` : `${label} is the first box, so nothing is taken from the record.`} Nothing outside is called or written for them.</li>
            <li>{label}{est && est.boxes.length > 1 ? ` and the ${est.boxes.length - 1} after it` : ''} run again{modelLabel ? ` on ${modelLabel}` : ''}{changedPrompt ? ' with your prompt text' : ''}.</li>
            <li>{est ? <>Estimated cost {usd(est.estimateUsd)}.</> : 'The cost could not be estimated.'} {hasRealModel ? `${modelLabel} uses a real model: it is called and billed.` : 'A stand-in model costs nothing in real money.'}</li>
          </ul>
        </Confirm>
      )}
    </section>
  )
}

// ---- other tabs -------------------------------------------------------------------------------------------------

function DataTab({ run, parent }: { run: RunView; parent?: RunView }) {
  const r = run.run
  const changes = useMemo(() => diffJson(r.input, r.output), [r.input, r.output])
  const versus = useMemo(() => (parent ? diffJson(parent.run.output, r.output) : []), [parent, r.output])
  return (
    <div className="col">
      <div className="op-two">
        <section className="card"><h2>What came in</h2><Code value={r.input ?? null} label={r.trigger ? `Input from ${r.trigger}` : 'Input'} /></section>
        <section className="card"><h2>What came out</h2>{r.output === null || r.output === undefined ? <p className="muted">{r.status === 'finished' ? 'The run finished with no output.' : 'There is no result yet.'}</p> : <Code value={r.output} label="Result" />}</section>
      </div>
      {r.output != null && <section className="card"><h2>What the run changed</h2><p className="small muted">Fields of the final result compared with the input.</p><ChangeList changes={changes} before="Input" after="Result" /></section>}
      {parent && <section className="card"><h2>Compared with the original run</h2><p className="small muted">Run {short(parent.run.id)} ended {parent.run.status} and cost {usd(parent.run.costUsd)}. This run ended {r.status} and cost {usd(r.costUsd)}.</p><ChangeList changes={versus} before="Original" after="This run" empty="The result is the same as the original run's." /></section>}
    </div>
  )
}

function EventsTab({ events, start, label }: { events: EventRow[]; start: string; label: (n: string) => string }) {
  const [calls, setCalls] = useState(true)
  const rows = calls ? events : events.filter((e) => !e.type.startsWith('call.'))
  return (
    <section className="card flush">
      <div className="op-section-head" style={{ padding: 'var(--s3) var(--s4)' }}><span className="small muted">Everything the system recorded for this run, in order. Times are from the start of the run.</span><button className="sm" aria-pressed={calls} onClick={() => setCalls(!calls)}>{calls ? 'Calls: shown' : 'Calls: hidden'}</button></div>
      {rows.length === 0 ? <EmptyState title="No events yet" /> : (
        <ol className="op-events">
          {rows.map((e) => (
            <li key={e.seq} data-bad={/failed|exceeded|blocked/.test(e.type)}>
              <span className="op-num muted small">+{dur(Math.max(0, new Date(e.ts).getTime() - new Date(start).getTime()))}</span>
              <span><b>{EVENT_WORDS[e.type] ?? e.type}</b>{e.nodeId ? <span className="muted"> at {label(e.nodeId)}</span> : null}{e.data?.error ? <span className="op-wrap"> : {String(e.data.error)}</span> : null}</span>
              <details><summary className="small muted">Details</summary><Code value={e.data} label={e.type} max={200} /></details>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}

function ReplaysTab({ run }: { run: RunView }) {
  return (
    <section className="card flush">
      {run.replays.length === 0 ? <EmptyState title="Nothing has been made from this run">Use Rerun from a box to try another model or prompt on this run. Each attempt shows up here with its cost, and you can compare its result with this one.</EmptyState> : (
        <ul className="op-cards" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
          {run.replays.map((x) => (
            <li key={x.id}><a className="op-rowcard" href={`#/runs/${x.id}`}><span className="top"><span className="row"><StatusPill status={x.status} /><b className="op-mono">{short(x.id)}</b></span><span className="small muted">{ago(x.createdAt)}</span></span><span className="meta"><span>{usd(x.costUsd)}</span><span>{x.mode}</span><span>Open it and choose Input and result to compare</span></span></a></li>
          ))}
        </ul>
      )}
    </section>
  )
}

interface CaseCheck { name: string; status: 'pass' | 'fail' | 'not run'; detail: string }
/** Keeps what this box got and gave as a real test case of the box: its code must keep giving this answer, in every Build too. */
function KeepBoxCase({ runId, n }: { runId: string; n: NodeRow }) {
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<{ added: boolean; name: string; file: string; checks: CaseCheck[] }>()
  const keep = async () => {
    setBusy(true)
    try {
      const save = (more: { keepHiddenValues?: boolean } = {}) => POST<{ added: boolean; name: string; file: string; checks: CaseCheck[] }>(`/api/runs/${runId}/boxes/${n.nodeId}/case`, { visit: n.visit, ...more })
      const r = await save().catch(async (e) => {
        if (!(e instanceof ApiError && e.body?.hiddenValues)) throw e
        const yes = await confirmDialog({ title: 'Write the hidden values into the project?', body: <p>{e.message}</p>, confirmLabel: 'Keep the real values', tone: 'danger' })
        return yes ? save({ keepHiddenValues: true }) : undefined
      })
      if (!r) return
      setDone(r)
      toast(r.added ? `Kept as the test case "${r.name}".` : `This input is already the test case "${r.name}".`)
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }
  const mine = done?.checks.find((c) => c.name.endsWith(`real case "${done.name}"`))
  return (
    <div className="row small" style={{ gap: 'var(--s2)', flexWrap: 'wrap' }}>
      {!done && <button type="button" onClick={() => void keep()} disabled={busy}>{busy ? <Spinner /> : 'Keep as a test case of this box'}</button>}
      {!done && <span className="muted">Its code, now and after every Build, must give this same answer for this input.</span>}
      {done && <span>Kept in <code>{done.file}</code>.{mine ? ` With the code as it is: ${mine.status === 'pass' ? 'gives the same answer.' : mine.status === 'fail' ? `differs. ${mine.detail}` : `not run. ${mine.detail}`}` : ''}</span>}
    </div>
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
  return (
    <section className="card" aria-label="Rate this run" style={{ marginBottom: 'var(--s4)' }}>
      <div className="row">
        <b>Was this run good?</b>
        <button className="sm" disabled={!!busy} onClick={() => save('pass')}>{busy === 'pass' ? <Spinner /> : 'Pass'}</button>
        <button className="sm op-danger" disabled={!!busy} onClick={() => save('fail')}>{busy === 'fail' ? <Spinner /> : 'Fail'}</button>
        <input type="text" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional note" aria-label="Note" style={{ minWidth: 220 }} />
        {(saved ?? earlier.data?.label) && <Tag tone={(saved ?? earlier.data?.label) === 'pass' ? 'g' : 'w'}>Saved: {saved ?? earlier.data?.label}</Tag>}
      </div>
      <span className="small muted">Your answer is kept and used when judges are checked against human opinion.</span>
    </section>
  )
}

void Async
void Meter