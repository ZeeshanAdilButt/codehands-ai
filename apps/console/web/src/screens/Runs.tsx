import { useEffect, useMemo, useRef, useState } from 'react'
import { go, useGet } from '../api'
import { PageHead } from '../ui'
import { DataTable, type Column } from '../ui'
import { EmptyState, ErrorState, Section, Segmented, SearchBox, StatusPill, Pager, Tag, Skeleton, ago, dur, exact, num, plural, short, usd, useNarrow, useQuery, useStored } from '../operate-ui'
import { WAITING_FOR } from '../waterfall'
import { RunDetail } from './RunDetail'
import { Review } from './Review'
import { Tests } from './Tests'

export { RunDetail, Review, Tests }

interface RunRow {
  id: string; workflow: string; bundleId: string | null; status: string; mode: string; trigger: string | null; customer: string | null
  costUsd: number; tokens: number; error: string | null; parentRunId: string | null; createdAt: string; finishedAt: string | null
  durationMs: number | null; boxes: number; stoppedAt: string | null; waitingSince: string | null
  waitingFor: { kind: string; until: string | null } | null
}
interface RunList {
  items: RunRow[]; total: number; totalCostUsd: number; limit: number; offset: number; counts: Record<string, number>
  workflows: { value: string; runs: number }[]; triggers: { value: string; runs: number }[]; customers: { value: string; runs: number }[]
  causes: { cause: string; nodeId: string | null; count: number; runIds: string[]; lastSeen: string }[]
}

const RANGES: [string, string, number][] = [['all', 'Any time', 0], ['1h', 'Last hour', 3600e3], ['24h', 'Last 24 hours', 86400e3], ['7d', 'Last 7 days', 7 * 86400e3], ['30d', 'Last 30 days', 30 * 86400e3]]
const SORTS: [string, string][] = [['newest', 'Newest first'], ['oldest', 'Oldest first'], ['cost', 'Most expensive'], ['duration', 'Slowest']]
const FILTER_KEYS = ['status', 'workflow', 'trigger', 'customer', 'range', 'from', 'to', 'q', 'sort', 'replays'] as const
type Params = Partial<Record<(typeof FILTER_KEYS)[number], string>>
interface View { id: string; name: string; params: Params; own?: boolean }

const BUILT_IN: View[] = [
  { id: 'attention', name: 'Needs attention', params: { status: 'waiting,failed' } },
  { id: 'failed-day', name: 'Failed in the last day', params: { status: 'failed', range: '24h' } },
  { id: 'costly', name: 'Most expensive this week', params: { sort: 'cost', range: '7d' } },
  { id: 'slow', name: 'Slowest', params: { sort: 'duration' } },
]

const STATUS_TABS: [string, string][] = [['', 'All'], ['waiting', 'Needs you'], ['failed', 'Failed'], ['running,queued', 'Running'], ['finished', 'Finished'], ['cancelled', 'Cancelled']]

const norm = (p: Params) => JSON.stringify(FILTER_KEYS.map((k) => (p[k] && p[k] !== 'newest' && p[k] !== 'all' ? [k, p[k]] : null)).filter(Boolean))

/** Rounded to the minute so the address of the call stays the same between refreshes. */
const sinceIso = (range: string) => {
  const r = RANGES.find((x) => x[0] === range)
  return r && r[2] ? new Date(Math.floor((Date.now() - r[2]) / 60000) * 60000).toISOString() : ''
}

export function Runs() {
  const Q = useQuery()
  const narrow = useNarrow()
  const params: Params = Object.fromEntries(FILTER_KEYS.map((k) => [k, Q.get(k)]))
  const offset = Math.max(0, Number(Q.get('o')) || 0)
  const [live, setLive] = useStored('jiffy-runs-live', true)
  const [visible, setVisible] = useState(!document.hidden)
  useEffect(() => {
    const f = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', f)
    return () => document.removeEventListener('visibilitychange', f)
  }, [])

  const from = params.range && params.range !== 'custom' ? sinceIso(params.range) : params.from ? new Date(`${params.from}T00:00:00`).toISOString() : ''
  const to = params.range === 'custom' && params.to ? new Date(`${params.to}T23:59:59`).toISOString() : ''
  const url = useMemo(() => {
    const u = new URLSearchParams()
    for (const [k, v] of Object.entries({ status: params.status, workflow: params.workflow, trigger: params.trigger, customer: params.customer, q: params.q, sort: params.sort, from, to })) if (v) u.set(k, v)
    u.set('mode', params.replays ? 'all' : 'live,test')
    u.set('limit', '50')
    if (offset) u.set('offset', String(offset))
    return `/v1/run-list?${u}`
  }, [params.status, params.workflow, params.trigger, params.customer, params.q, params.sort, params.replays, from, to, offset])
  const list = useGet<RunList>(url, { every: live && visible ? 5000 : undefined })

  // when did we last hear from the server, and which rows are new since the previous answer
  const [stamp, setStamp] = useState(Date.now())
  const [, tick] = useState(0)
  const seen = useRef<Set<string>>(new Set())
  const fresh = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!list.data) return
    fresh.current = seen.current.size && offset === 0 ? new Set(list.data.items.filter((r) => !seen.current.has(r.id)).map((r) => r.id)) : new Set()
    seen.current = new Set(list.data.items.map((r) => r.id))
    setStamp(Date.now())
  }, [list.data, offset])
  useEffect(() => { const id = setInterval(() => tick((n) => n + 1), 10000); return () => clearInterval(id) }, [])

  const [views, setViews] = useStored<View[]>('jiffy-run-views', [])
  const [naming, setNaming] = useState(false)
  const [viewName, setViewName] = useState('')
  const filtered = norm(params) !== '[]'
  const set = (patch: Params) => Q.set({ ...patch, o: undefined })
  const clear = () => Q.set(Object.fromEntries([...FILTER_KEYS, 'o'].map((k) => [k, undefined])))
  const allViews = [...BUILT_IN, ...views.map((v) => ({ ...v, own: true }))]
  const activeView = allViews.find((v) => norm(v.params) === norm(params))

  const d = list.data
  const counts = d?.counts ?? {}
  const sum = (...s: string[]) => s.reduce((a, k) => a + (counts[k] ?? 0), 0)
  const allCount = Object.values(counts).reduce((a, b) => a + b, 0)
  const tabs = STATUS_TABS.map(([v, label]) => ({ value: v, label, count: !d ? undefined : v === '' ? allCount : sum(...v.split(',')) }))
  if (!tabs.some((t) => t.value === (params.status ?? ''))) tabs.push({ value: params.status ?? '', label: (params.status ?? '').split(',').map((s) => STATUS_TABS.find((t) => t[0] === s)?.[1] ?? s).join(' and '), count: d ? sum(...(params.status ?? '').split(',')) : undefined })
  const waitingNow = counts.waiting ?? 0
  const failedNow = counts.failed ?? 0

  return (
    <>
      <PageHead title="Runs" sub={"Every time a workflow ran, what went wrong, and what is waiting."}>
        <button className="sm" aria-pressed={live} onClick={() => setLive(!live)} title="Refresh the list every 5 seconds while this page is open">{live ? 'Live: on' : 'Live: off'}</button>
        <button className="sm" onClick={list.reload}>Refresh</button>
      </PageHead>

      {(waitingNow > 0 || failedNow > 0) && !params.status && (
        <div className="op-stats" aria-label="What needs you">
          <button className="op-stat" style={{ textAlign: 'left', cursor: 'pointer' }} onClick={() => set({ status: 'waiting' })} disabled={!waitingNow}><span className="op-stat-label">Waiting</span><span className="op-stat-value">{num(waitingNow)}</span><span className="op-stat-sub">See what each one waits for</span></button>
          <button className="op-stat" data-tone={failedNow ? 'b' : undefined} style={{ textAlign: 'left', cursor: 'pointer' }} onClick={() => set({ status: 'failed' })} disabled={!failedNow}><span className="op-stat-label">Failed</span><span className="op-stat-value">{num(failedNow)}</span><span className="op-stat-sub">See why, grouped by cause</span></button>
          <div className="op-stat"><span className="op-stat-label">In this view</span><span className="op-stat-value">{num(allCount)}</span><span className="op-stat-sub">{usd(d?.totalCostUsd)} spent</span></div>
        </div>
      )}

      <section className="card" aria-label="Filters">
        <div className="op-views" role="group" aria-label="Saved views">
          <span className="small muted">Views</span>
          {allViews.map((v) => (
            <span key={v.id} className="op-view">
              <button aria-pressed={activeView?.id === v.id} onClick={() => (activeView?.id === v.id ? clear() : Q.set({ ...Object.fromEntries(FILTER_KEYS.map((k) => [k, undefined])), ...v.params, o: undefined }))}>{v.name}</button>
              {v.own && <button className="x" aria-label={`Delete the view ${v.name}`} onClick={() => setViews(views.filter((x) => x.id !== v.id))}>x</button>}
            </span>
          ))}
          {filtered && !activeView && !naming && <button className="sm" onClick={() => setNaming(true)}>Save this view</button>}
          {naming && (
            <form className="row" onSubmit={(e) => { e.preventDefault(); if (!viewName.trim()) return; setViews([...views, { id: `v${Date.now()}`, name: viewName.trim().slice(0, 40), params: Object.fromEntries(FILTER_KEYS.filter((k) => params[k]).map((k) => [k, params[k]])) }]); setViewName(''); setNaming(false) }}>
              <input type="text" aria-label="Name of the view" autoFocus placeholder="Name this view" value={viewName} onChange={(e) => setViewName(e.target.value)} style={{ width: 180 }} />
              <button className="sm pri" type="submit" disabled={!viewName.trim()}>Save</button>
              <button className="sm" type="button" onClick={() => setNaming(false)}>Cancel</button>
            </form>
          )}
        </div>

        <Segmented label="Status" options={tabs} value={params.status ?? ''} onChange={(v) => set({ status: v })} />

        <Fold narrow={narrow} open={filtered}>
        <div className="op-toolbar">
          <label className="field grow">Search<SearchBox label="Search runs" value={params.q ?? ''} onChange={(v) => set({ q: v })} placeholder="Run id, customer, workflow or error text" /></label>
          <label className="field">Workflow<select value={params.workflow ?? ''} onChange={(e) => set({ workflow: e.target.value })}><option value="">All workflows</option>{(d?.workflows ?? []).map((w) => <option key={w.value} value={w.value}>{w.value} ({w.runs})</option>)}</select></label>
          <label className="field">Started by<select value={params.trigger ?? ''} onChange={(e) => set({ trigger: e.target.value })}><option value="">Anything</option>{(d?.triggers ?? []).map((w) => <option key={w.value} value={w.value}>{w.value} ({w.runs})</option>)}</select></label>
          <label className="field">Customer<select value={params.customer ?? ''} onChange={(e) => set({ customer: e.target.value })}><option value="">All customers</option>{(d?.customers ?? []).map((w) => <option key={w.value} value={w.value}>{w.value} ({w.runs})</option>)}</select></label>
          <label className="field">When<select value={params.range || (params.from ? 'custom' : 'all')} onChange={(e) => set({ range: e.target.value === 'all' ? '' : e.target.value, from: undefined, to: undefined })}>{RANGES.map((r) => <option key={r[0]} value={r[0]}>{r[1]}</option>)}<option value="custom">Between dates</option></select></label>
          {(params.range === 'custom' || (!params.range && params.from)) && (
            <>
              <label className="field">From<input type="date" value={params.from ?? ''} onChange={(e) => Q.set({ range: 'custom', from: e.target.value, o: undefined })} /></label>
              <label className="field">To<input type="date" value={params.to ?? ''} onChange={(e) => Q.set({ range: 'custom', to: e.target.value, o: undefined })} /></label>
            </>
          )}
          <label className="field">Order<select value={params.sort || 'newest'} onChange={(e) => set({ sort: e.target.value })}>{SORTS.map((s) => <option key={s[0]} value={s[0]}>{s[1]}</option>)}</select></label>
          <button className="sm" aria-pressed={!!params.replays} onClick={() => set({ replays: params.replays ? '' : '1' })} title="Replays and reruns are runs made from another run">{params.replays ? 'Replays: shown' : 'Replays: hidden'}</button>
          {filtered && <button className="sm" onClick={clear}>Clear filters</button>}
        </div>
        </Fold>
      </section>

      {d && d.causes.length > 0 && (params.status === 'failed' || !params.status) && failedNow > 0 && <Causes key={params.status ?? 'all'} causes={d.causes} failed={failedNow} open0={params.status === 'failed'} />}

      <Section flush>
        <div className="op-section-head" style={{ padding: 'var(--s3) var(--s4) 0' }} aria-live="polite">
          <span className="small muted">{d ? <>{plural(d.total, 'run')}{filtered ? ' match these filters' : ''}, {usd(d.totalCostUsd)} in total. Updated {ago(new Date(stamp).toISOString())}{live && visible ? ', refreshing every 5 seconds' : ''}.</> : 'Loading runs'}</span>
        </div>
        {list.error && !d ? <ErrorState what="runs" error={list.error} retry={list.reload} /> : !d ? <Skeleton rows={8} label="Loading runs" /> : d.items.length === 0 ? (
          filtered ? <EmptyState title="No runs match these filters" action={<button onClick={clear}>Clear filters</button>}>Try a wider date range, another status, or a shorter search.</EmptyState>
            : <EmptyState title="No runs yet" action={<><a href="#/"><button>Open a workflow</button></a><a href="#/schedules"><button>Set up a schedule</button></a></>}>A run starts when a workflow gets an email, a web request, a message on a queue, a schedule fires, or you start one from a client folder. It shows up here the moment it begins.</EmptyState>
        ) : (
          <DataTable<RunRow> caption="Runs" rows={d.items} rowKey={(r) => r.id} rowHref={(r) => `#/runs/${r.id}`} columns={columns(fresh.current)} />
        )}
        {d && <Pager offset={d.offset} limit={d.limit} total={d.total} onPage={(o) => Q.set({ o: o ? String(o) : undefined })} />}
      </Section>
    </>
  )
}

const columns = (fresh: Set<string>): Column<RunRow>[] => [
  { key: 'status', header: 'Status', cell: (r) => <StatusPill status={r.status} /> },
  { key: 'run', header: 'Run', primary: true, cell: (r) => <><span className="op-mono" aria-label={`Run ${short(r.id)}`}>{short(r.id)}</span>{r.mode !== 'live' && <> <Tag title={r.mode === 'test' ? 'A draft, staging or test run: it does not count as live' : 'Made from another run'}>{r.mode}</Tag></>}{fresh.has(r.id) && <> <Tag tone="a">new</Tag></>}</> },
  { key: 'workflow', header: 'Workflow', cell: (r) => <span className="op-wrap">{r.workflow}</span> },
  { key: 'customer', header: 'Customer', cell: (r) => r.customer ?? <span className="muted">none</span> },
  { key: 'trigger', header: 'Started by', secondary: true, cell: (r) => r.trigger ?? <span className="muted">unknown</span> },
  { key: 'started', header: 'Started', cell: (r) => <span className="muted op-num" title={exact(r.createdAt)}>{ago(r.createdAt)}</span> },
  { key: 'duration', header: 'Duration', align: 'right', cell: (r) => <span className="op-num">{r.status === 'queued' ? '-' : dur(r.durationMs)}</span> },
  { key: 'cost', header: 'Cost', align: 'right', cell: (r) => <span className="op-num">{usd(r.costUsd)}</span> },
  { key: 'where', header: 'Where it stopped', cell: (r) => <Where r={r} /> },
]

/** Where a run stopped and why, in a line. A finished run has nothing to say. */
function Where({ r }: { r: RunRow }) {
  if (r.status === 'waiting') return <span className="op-stack"><b>{r.stoppedAt ?? 'A review'}</b><span className="small muted">{r.waitingFor?.kind === 'time' && r.waitingFor.until ? `Waiting until ${exact(r.waitingFor.until)}` : <>{WAITING_FOR[r.waitingFor?.kind ?? 'person'] ?? 'Waiting'}{r.waitingSince ? ` for ${dur(Date.now() - new Date(r.waitingSince).getTime())}` : ''}</>}</span></span>
  if (r.status === 'failed') return <span className="op-stack"><b>{r.stoppedAt ?? 'Before the first box'}</b><span className="small muted op-ellipsis" title={r.error ?? ''}>{r.error ?? 'No reason recorded'}</span></span>
  if (r.status === 'running' || r.status === 'queued') return <span className="op-stack"><b>{r.stoppedAt ?? 'Not started'}</b><span className="small muted">{r.status === 'queued' ? 'In the queue' : 'Working on it'}</span></span>
  if (r.status === 'cancelled') return <span className="muted">Cancelled{r.stoppedAt ? ` at ${r.stoppedAt}` : ''}</span>
  return <span className="muted">{plural(r.boxes, 'box', 'boxes')} ran</span>
}

function Causes({ causes, failed, open0 }: { causes: RunList['causes']; failed: number; open0: boolean }) {
  const [open, setOpen] = useState(open0)
  return (
    <Section flush id="causes" title="Why runs failed" hint={`${plural(failed, 'failed run')} grouped by what went wrong. Ids and numbers in the message are ignored, so "order 12 not found" and "order 98 not found" count as one cause.`} actions={<button className="sm" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Show'}</button>}>
      {open && (
        <ol className="op-causes" aria-label="Failure causes">
          {causes.map((c) => (
            <li key={`${c.nodeId}|${c.cause}`}>
              <span className="what"><b className="op-wrap">{c.cause}</b><span className="small muted">{c.nodeId ? `At the box ${c.nodeId}` : 'Before the first box'}. Last seen {ago(c.lastSeen)}.</span></span>
              <span className="n" aria-label={`${plural(c.count, 'run')}, ${Math.round((c.count / Math.max(1, failed)) * 100)} percent of failures`}>{c.count}<span className="small muted" style={{ display: 'block', font: '12px var(--fb)' }}>{Math.round((c.count / Math.max(1, failed)) * 100)}%</span></span>
              <span className="links"><span className="muted">Examples:</span>{c.runIds.map((id) => <a key={id} className="op-mono" href={`#/runs/${id}`}>{short(id)}</a>)}</span>
            </li>
          ))}
        </ol>
      )}
    </Section>
  )
}


/** On a phone the filter fields fold away behind one line, open when a filter is on. */
function Fold({ narrow, open, children }: { narrow: boolean; open: boolean; children: React.ReactNode }) {
  return narrow ? <details open={open}><summary className="small"><b>Filters</b>{open ? ' (some are on)' : ''}</summary><div style={{ paddingTop: 'var(--s3)' }}>{children}</div></details> : <>{children}</>
}
