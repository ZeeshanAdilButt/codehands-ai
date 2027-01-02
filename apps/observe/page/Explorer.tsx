import { useEffect, useRef, useState } from 'react'
import type { Project, Range, Stats, TraceSummary } from '../src/store.ts'
import { link, Problem, type Place } from './App.tsx'
import { call, useGet } from './api.ts'
import { Detail } from './Detail.tsx'
import { Icon } from './icons.tsx'
import { ago, count, money, percent, stateOf, time } from './words.ts'

const EVERY = 10_000
const RANGE_WORDS: Record<Range, string> = { '24h': 'Last 24 hours', '7d': 'Last 7 days', '30d': 'Last 30 days' }
const STATUS_WORDS = { '': 'All statuses', error: 'Error', ok: 'Success', running: 'Running' }

/** A line of the parts of the range. A part with no runs has no value: the line goes on to the next one that has. */
function Spark({ values, tone }: { values: (number | null)[]; tone: string }) {
  const points = values.flatMap((v, i) => (v === null ? [] : [[i, v] as const]))
  if (points.length < 2) return null
  const top = Math.max(...points.map((p) => p[1])) || 1
  return <svg className={`spark ${tone}`} viewBox="0 0 120 40" preserveAspectRatio="none" aria-hidden="true"><polyline vectorEffect="non-scaling-stroke" points={points.map(([i, v]) => `${(i / (values.length - 1)) * 116 + 2},${37 - (v / top) * 34}`).join(' ')} /></svg>
}

function Cards({ s }: { s?: Stats }) {
  const card = (label: string, value: string | undefined, tone: string, values: (number | null)[] = []) => (
    <div className="card"><div><h2>{label}</h2><p className="big">{value ?? '\u2007'}</p></div><Spark values={values} tone={tone} /></div>
  )
  return (
    <section className="cards" aria-label="Totals">
      {card('Total traces', s && count(s.traces), 'green', s?.series.map((b) => b.traces))}
      {card('Error rate', s && percent(s.errorRate), 'red', s?.series.map((b) => b.errorRate))}
      {card('P95 latency', s && time(s.p95Ms), 'blue', s?.series.map((b) => b.p95Ms))}
      {card('Total cost', s && money(s.costUsd), 'purple', s?.series.map((b) => b.costUsd))}
    </section>
  )
}

export const State = ({ t, now }: { t: { status: string; updatedAt?: number }; now: number }) => { const [look, word] = stateOf(t, now); return <span className={`state ${look}`}>{word}</span> }

function Import({ project, onDone }: { project: Project; onDone: () => void }) {
  const file = useRef<HTMLInputElement>(null)
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const take = async (f: File) => {
    setBusy(true); setNote(null)
    try {
      const data = JSON.parse(await f.text().then((t) => t.replace(/^\ufeff/, ''))) as unknown
      const spans = Array.isArray(data) ? data : (data as { spans?: unknown[] } | null)?.spans
      if (!Array.isArray(spans) || !spans.length) throw new Error('The file has no list of spans. The Connect page shows the format.')
      for (let i = 0; i < spans.length; i += 200) {
        try { await call('POST', `/projects/${project.id}/import`, { spans: spans.slice(i, i + 200) }) }
        catch (e) { throw new Error(`${(e as Error).message.replace(/^spans\.(\d+)/, (_, n) => `Span ${i + Number(n) + 1}`)}${i ? ` The first ${count(i)} spans are in.` : ''}`) }
      }
      setNote({ text: `${count(spans.length)} spans are in.`, bad: false })
    } catch (e) { setNote({ text: e instanceof SyntaxError ? 'This file is not JSON.' : (e as Error).message, bad: true }) }
    setBusy(false); onDone()
  }
  return (
    <>
      {note && <span className={note.bad ? 'note bad' : 'note'} role="status">{note.text}</span>}
      <input ref={file} type="file" accept=".json,application/json" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void take(f) }} />
      <button className="main" disabled={busy} onClick={() => file.current?.click()}><Icon name="upload" />{busy ? 'Importing' : 'Import traces'}</button>
    </>
  )
}

export function Explorer({ project, place, trace, onSample, busy }: { project: Project; place: Place; trace?: string; onSample: () => void; busy: boolean }) {
  const review = place === 'review'
  const [range, setRange] = useState<Range>('7d')
  const [status, setStatus] = useState('')
  const [typed, setTyped] = useState('')
  const [q, setQ] = useState('')
  useEffect(() => { const t = setTimeout(() => setQ(typed.trim()), 250); return () => clearTimeout(t) }, [typed])

  const query = new URLSearchParams({ ...(review ? { flagged: '1' } : { range }), ...(status ? { status } : {}), ...(q ? { q } : {}) }).toString()
  const base = `/projects/${encodeURIComponent(project.id)}`
  const stats = useGet<Stats>(review ? null : `${base}/stats?range=${range}`, EVERY)
  const first = useGet<{ traces: TraceSummary[]; next: string | null }>(`${base}/traces?${query}`, EVERY)
  // further pages belong to the question they were asked for
  const [more, setMore] = useState<{ query: string; traces: TraceSummary[]; next: string | null }>({ query: '', traces: [], next: null })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const extra = more.query === query ? more : null
  const have = new Set(first.data?.traces.map((t) => t.id))
  const rows = [...(first.data?.traces ?? []), ...(extra?.traces.filter((t) => !have.has(t.id)) ?? [])]
  const next = extra ? extra.next : first.data?.next
  const older = async () => {
    setLoading(true); setError('')
    try {
      const page = await call<{ traces: TraceSummary[]; next: string | null }>('GET', `${base}/traces?${query}&cursor=${encodeURIComponent(next!)}`)
      // what the first page shows now is kept, because newer runs push its last ones off it
      setMore({ query, traces: [...rows, ...page.traces], next: page.next })
    } catch (e) { setError((e as Error).message) }
    setLoading(false)
  }
  const refresh = () => { first.again(); stats.again() }
  const now = Date.now()
  const filtered = !!(q || status)
  const nothing = first.data && !rows.length && !filtered && !review && stats.data?.traces === 0

  return (
    <div className={trace ? 'page with-panel' : 'page'}>
      <header className="top">
        <p className="crumbs">{project.name}<span aria-hidden="true">/</span><b>{review ? 'Review queue' : 'Traces'}</b></p>
        <div className="actions">
          {project.sample ? <button disabled={busy} onClick={() => { onSample(); }} title="These runs are made up. Press to make them again with today's times."><Icon name="flask" size={16} />Sample data</button> : <Import project={project} onDone={refresh} />}
        </div>
      </header>
      <div className="head">
        <h1>{review ? 'Review queue' : 'Trace explorer'}</h1>
        {!review && <label className="select"><span className="sr">Time</span><select value={range} onChange={(e) => setRange(e.target.value as Range)}>{Object.entries(RANGE_WORDS).map(([v, w]) => <option key={v} value={v}>{w}</option>)}</select><Icon name="down" size={16} /></label>}
      </div>
      {!review && (stats.error && !stats.data ? <Problem text={stats.error} again={stats.again} /> : <Cards s={stats.data} />)}
      <div className="split">
        <section className="list" aria-label="Runs">
          <div className="filters">
            <label className="find"><span className="sr">Search runs</span><Icon name="search" /><input type="search" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Search name, error, input or user ID" /></label>
            <label className="select"><span className="sr">Status</span><select value={status} onChange={(e) => setStatus(e.target.value)}>{Object.entries(STATUS_WORDS).map(([v, w]) => <option key={v} value={v}>{w}</option>)}</select><Icon name="down" size={16} /></label>
          </div>
          {(first.error || error) && <Problem text={first.error ?? error} again={first.error ? first.again : undefined} />}
          {!first.data ? !first.error && <p className="quiet pad" role="status">Loading runs</p> : rows.length ? (
            <>
              <table>
                <thead><tr><th scope="col">Run name</th><th scope="col">Status</th><th scope="col" className="num wide">Cost</th><th scope="col" className="num">Latency</th><th scope="col" className="num wide">Started</th></tr></thead>
                <tbody>{rows.map((t) => (
                  <tr key={t.id} className={t.id === trace ? 'on' : undefined}>
                    <td><a href={link(project.id, place, t.id)} aria-current={t.id === trace ? 'true' : undefined}>{t.name}</a>{t.flaggedAt && !review ? <span className="flagged" title="Flagged for review"><Icon name="flag" size={14} /><span className="sr">Flagged for review</span></span> : null}</td>
                    <td><State t={t} now={now} /></td><td className="num wide">{money(t.costUsd)}</td><td className="num">{t.latencyMs === null ? '' : time(t.latencyMs)}</td><td className="num wide" title={new Date(t.startedAt).toLocaleString()}>{ago(t.startedAt, now)}</td>
                  </tr>
                ))}</tbody>
              </table>
              {next && <button className="older" disabled={loading} onClick={older}>{loading ? 'Loading' : 'Show older runs'}</button>}
            </>
          ) : (
            <div className="empty small">{review && !filtered ? <><h2>Nothing to review</h2><p>Open a run and press Flag for review to put it here.</p></>
              : nothing ? <><h2>No runs in this time</h2><p>Connect your product, or choose a longer time above.</p><a className="button main" href={link(project.id, 'connect')}>Connect</a></>
                : <><h2>No run matches</h2><p>Try other words or another status.</p><button onClick={() => { setTyped(''); setQ(''); setStatus('') }}>Clear the search</button></>}</div>
          )}
        </section>
        {trace && <Detail key={trace} base={base} id={trace} back={link(project.id, place)} onChange={refresh} />}
      </div>
    </div>
  )
}
