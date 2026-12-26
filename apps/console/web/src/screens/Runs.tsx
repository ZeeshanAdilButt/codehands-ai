import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Hosted, go, useGet } from '../api'
import { PageHead } from '../ui'
import { DataTable, type Column } from '../ui'
import { EmptyState, ErrorState, Section, Segmented, SearchBox, RunStrip, StatusPill, Pager, Tag, Skeleton, ago, causeWords, dur, exact, num, plural, short, usd, useNarrow, useQuery, useStepNames, useStored } from '../operate-ui'
import { WAITING_FOR } from '../waterfall'
import { RunDetail } from './RunDetail'
import { playgroundLink } from './Playground'
import { Review } from './Review'
import { Tests } from './Tests'
import { useWorkflowNames } from '../workflow-names'

export { RunDetail, Review, Tests }

interface RunRow {
  id: string; workflow: string; bundleId: string | null; status: string; mode: string; trigger: string | null; customer: string | null
  costUsd: number; tokens: number; error: string | null; parentRunId: string | null; createdAt: string; finishedAt: string | null
  durationMs: number | null; boxes: number; stoppedAt: string | null; waitingSince: string | null; about?: string | null
  waitingFor: { kind: string; until: string | null } | null
}
interface RunList {
  items: RunRow[]; total: number; totalCostUsd: number; limit: number; offset: number; counts: Record<string, number>
  workflows: { value: string; runs: number }[]; triggers: { value: string; runs: number }[]; customers: { value: string; runs: number }[]
  causes: { cause: string; example?: string; nodeId: string | null; count: number; runIds: string[]; lastSeen: string }[]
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
  const { nameOf } = useWorkflowNames()
  const hosted = useContext(Hosted)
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
  // the filters used less often are behind one button, which stays open while one of them is on
  const extra = [params.trigger, params.replays, params.sort && params.sort !== 'newest', narrow && (params.workflow || params.customer || params.range || params.from)].filter(Boolean).length
  const [more, setMore] = useState(extra > 0)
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
  const name = useStepNames((d?.items ?? []).map((r) => r.workflow))
  const failedNow = counts.failed ?? 0
  const everyday = <>
    <select aria-label="Workflow" value={params.workflow ?? ''} onChange={(e) => set({ workflow: e.target.value })}><option value="">All workflows</option>{(d?.workflows ?? []).map((w) => <option key={w.value} value={w.value}>{nameOf(w.value)} ({w.runs})</option>)}</select>
    <select aria-label="Customer" value={params.customer ?? ''} onChange={(e) => set({ customer: e.target.value })}><option value="">All customers</option>{(d?.customers ?? []).map((w) => <option key={w.value} value={w.value}>{w.value} ({w.runs})</option>)}</select>
    <select aria-label="When" value={params.range || (params.from ? 'custom' : 'all')} onChange={(e) => set({ range: e.target.value === 'all' ? '' : e.target.value, from: undefined, to: undefined })}>{RANGES.map((r) => <option key={r[0]} value={r[0]}>{r[1]}</option>)}<option value="custom">Between dates</option></select>
  </>

  return (
    <>
      <PageHead title="Runs" sub={!d ? 'Loading the numbers' : allCount === 0 ? 'Nothing has run yet.' : <>{waitingNow > 0 ? <a href="#/runs?status=waiting">{num(waitingNow)} waiting</a> : 'Nothing is waiting'}, {num(failedNow)} failed, {num(sum('running', 'queued'))} running. {usd(d.totalCostUsd)} spent{filtered ? ' on these' : ''}.</>}>
        <button className="sm quiet op-live" aria-pressed={live} onClick={() => setLive(!live)} title="Refresh the list every 5 seconds while this page is open">{live ? 'Live: on' : 'Live: off'}</button>
        <button className="sm" onClick={list.reload}>Refresh</button>
        {!hosted && <a className="btn sm pri" href={params.workflow ? playgroundLink(params.workflow) : '#/workflows'}>Run a workflow</a>}
      </PageHead>

      {d && d.items.length > 4 && !offset && (params.sort || 'newest') === 'newest' && <RunStrip runs={d.items} max={narrow ? 40 : 50} say={(r) => sayRun(r, name, nameOf)} />}

      <section className="col" aria-label="Filters" style={{ gap: 'var(--s2)' }}>
        <Segmented label="Status" options={tabs} value={params.status ?? ''} onChange={(v) => set({ status: v })} />
        <div className="op-filters">
          <SearchBox label="Search runs" value={params.q ?? ''} onChange={(v) => set({ q: v })} placeholder="Search customer, error or run id" />
          {!narrow && everyday}
          <button aria-expanded={more} onClick={() => setMore(!more)}>{narrow ? 'Filters' : 'More filters'}{extra ? ` (${extra} on)` : ''}</button>
          {filtered && <button className="quiet" onClick={clear}>Clear filters</button>}
        </div>
        {(params.range === 'custom' || (!params.range && params.from)) && (
          <div className="op-more">
            <label className="field">From<input type="date" value={params.from ?? ''} onChange={(e) => Q.set({ range: 'custom', from: e.target.value, o: undefined })} /></label>
            <label className="field">To<input type="date" value={params.to ?? ''} onChange={(e) => Q.set({ range: 'custom', to: e.target.value, o: undefined })} /></label>
          </div>
        )}
        {more && (
          <div className="op-more">
            {narrow && everyday}
            <select aria-label="Started by" value={params.trigger ?? ''} onChange={(e) => set({ trigger: e.target.value })}><option value="">Started by anything</option>{(d?.triggers ?? []).map((w) => <option key={w.value} value={w.value}>{w.value} ({w.runs})</option>)}</select>
            <select aria-label="Order" value={params.sort || 'newest'} onChange={(e) => set({ sort: e.target.value })}>{SORTS.map((s) => <option key={s[0]} value={s[0]}>{s[1]}</option>)}</select>
            <label className="row" title="Replays and reruns are runs made from another run"><input type="checkbox" checked={!!params.replays} onChange={() => set({ replays: params.replays ? '' : '1' })} /> Show replays</label>
            <div className="op-views" role="group" aria-label="Saved views">
              <span className="small muted">Saved views</span>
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
          </div>
        )}
      </section>

      {d && d.causes.length > 0 && (params.status === 'failed' || !params.status) && failedNow > 0 && <Causes key={params.status ?? 'all'} causes={d.causes} failed={failedNow} open0={params.status === 'failed'} name={(id) => name(d.items.find((r) => r.stoppedAt === id)?.workflow ?? d.items[0]?.workflow, id)} />}

      <Section flush>
        {list.error && !d ? <ErrorState what="runs" error={list.error} retry={list.reload} /> : !d ? <Skeleton rows={8} label="Loading runs" /> : d.items.length === 0 ? (
          filtered ? <EmptyState title="No runs match these filters" action={<button onClick={clear}>Clear filters</button>}>Try a wider date range, another status, or a shorter search.</EmptyState>
            : <EmptyState title="No runs yet" action={<>{!hosted && <a className="btn pri" href="#/workflows">Try a workflow</a>}<a href="#/workflows"><button>Open a workflow</button></a><a href="#/schedules"><button>Set up a schedule</button></a></>}>A run starts when an email or a web request comes in, when a schedule is due, or when you start one yourself. It shows up here the moment it begins.</EmptyState>
        ) : (
          <DataTable<RunRow> caption="Runs" rows={d.items} rowKey={(r) => r.id} rowHref={(r) => `#/runs/${r.id}`} columns={columns(fresh.current, name, nameOf)} />
        )}
        {d && <Pager offset={d.offset} limit={d.limit} total={d.total} onPage={(o) => Q.set({ o: o ? String(o) : undefined })} />}
        {d && <p className="small muted" aria-live="polite">{filtered ? `${plural(d.total, 'run')} match these filters. ` : ''}Updated {ago(new Date(stamp).toISOString())}.</p>}
      </Section>
    </>
  )
}

type Name = (workflow: string, step: string | null) => string

const columns = (fresh: Set<string>, name: Name, nameOf: (workflow: string) => string): Column<RunRow>[] => [
  { key: 'run', header: 'Run', primary: true, cell: (r) => <span title={`Run ${r.id}`}>{nameOf(r.workflow)}{r.customer && <span className="op-for"> for {r.customer}</span>}<span className="sr">, run {short(r.id)}</span></span> },
  { key: 'status', header: 'Status', phone: 'end', cell: (r) => <span className="row" style={{ gap: 'var(--s1)', flexWrap: 'nowrap' }}><StatusPill status={r.status} />{r.mode !== 'live' && <Tag title={r.mode === 'test' ? 'A draft, staging or test run: it does not count as live' : 'Made from another run'}>{r.mode}</Tag>}{fresh.has(r.id) && <Tag>new</Tag>}</span> },
  { key: 'where', header: 'What happened', phone: 'wide', cell: (r) => <Where r={r} name={name} /> },
  { key: 'trigger', header: 'Started by', secondary: true, phone: 'hide', cell: (r) => <span className="muted">{r.trigger ?? 'unknown'}</span> },
  { key: 'started', header: 'Started', phone: 'bare', cell: (r) => <span className="muted op-num" title={exact(r.createdAt)}>{ago(r.createdAt)}</span> },
  { key: 'duration', header: 'Took', align: 'right', cell: (r) => <span className="op-num">{r.status === 'queued' ? '-' : dur(r.durationMs)}</span> },
  { key: 'cost', header: 'Cost', align: 'right', cell: (r) => <span className="op-num">{usd(r.costUsd)}</span> },
]

/** What a run did, in one line: where it stopped and why, or how far it got. */
function Where({ r, name }: { r: RunRow; name: Name }) {
  const at = r.stoppedAt ? name(r.workflow, r.stoppedAt) : ''
  if (r.status === 'waiting') {
    const w = r.waitingFor
    const words = (WAITING_FOR[w?.kind ?? 'person'] ?? 'Waiting').toLowerCase()
    return <span className="op-line">{at || 'A review'}<span className="muted">, {w?.kind === 'time' && w.until ? `waiting until ${exact(w.until)}` : `${words}${r.waitingSince ? ` for ${dur(Date.now() - new Date(r.waitingSince).getTime())}` : ''}`}</span></span>
  }
  if (r.status === 'failed') return <span className="op-line" title={r.error ?? ''}>{at || 'Before the first step'}<span className="muted">: {r.error ?? 'no reason recorded'}</span></span>
  if (r.status === 'queued') return <span className="muted">In the queue</span>
  if (r.status === 'running') return <span className="op-line">{at || 'Starting'}</span>
  if (r.status === 'cancelled') return <span className="muted">{at ? `Stopped at ${at}` : ''}</span>
  return r.about ? <span className="op-line" title={r.about}>{r.about}</span> : null
}

/** One run in a sentence, for the run line. */
function sayRun(r: RunRow, name: Name, nameOf: (workflow: string) => string): string {
  const at = r.stoppedAt ? ` at ${name(r.workflow, r.stoppedAt)}` : ''
  const what = r.status === 'failed' ? `Failed${at}: ${r.error?.replace(/^box "[^"]+" failed:\s*/i, '') ?? 'no reason recorded'}` : r.status === 'waiting' ? `Waits for a person${at}` : r.status === 'finished' ? `Finished${r.about ? `: ${r.about}` : ''}` : r.status === 'cancelled' ? `Cancelled${at}` : r.status === 'queued' ? 'In the queue' : `Running${at}`
  return `${nameOf(r.workflow)}${r.customer ? ` for ${r.customer}` : ''}, ${ago(r.createdAt)}. ${what}`
}

function Causes({ causes, failed, open0, name }: { causes: RunList['causes']; failed: number; open0: boolean; name: (step: string) => string }) {
  const [open, setOpen] = useState(open0)
  const top = causes[0]
  return (
    <section aria-label="Why runs failed" className="col" style={{ gap: 'var(--s2)' }}>
      <div className="op-why">
        <span className="op-line"><b>{plural(failed, 'run')} failed for {plural(causes.length, 'reason')}.</b> <span className="muted">Most often: {causeWords(top)} ({top.count})</span></span>
        <button className="sm" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide the reasons' : 'Show the reasons'}</button>
      </div>
      {open && (
        <ol className="op-causes" aria-label="Reasons">
          {causes.map((c) => (
            <li key={`${c.nodeId}|${c.cause}`}>
              <span className="what"><b className="op-wrap">{causeWords(c)}</b><span className="small muted">{c.nodeId ? `At ${name(c.nodeId)}` : 'Before the first step'}, last {ago(c.lastSeen)}. See {c.runIds.map((id, i) => <span key={id}>{i ? ', ' : ''}<a className="op-mono" href={`#/runs/${id}`}>{short(id)}</a></span>)}</span></span>
              <span className="n" aria-label={`${plural(c.count, 'run')}, ${Math.round((c.count / Math.max(1, failed)) * 100)} percent of failures`}>{c.count}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
