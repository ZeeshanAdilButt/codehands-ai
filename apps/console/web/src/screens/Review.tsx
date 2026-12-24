import { useEffect, useMemo, useRef, useState } from 'react'
import { POST, useGet } from '../api'
import { LoadMore, usePaged } from '../paged'
import { PageHead, Spinner, Tabs, toast } from '../ui'
import { Readable } from '../Readable'
import { labelOf } from '../readable-value'
import { Async, EmptyState, ErrorState, Meter, Section, Segmented, Skeleton, StatusPill, Tag, ago, dur, exact, plural, short, useNarrow, useShortcuts } from '../operate-ui'

interface Item {
  id: string; runId: string; nodeId: string; workflow: string; question: string; data: any; options: string[] | null; askedAt: string
  customer: string | null; trigger: string | null; source: any; correctionsBefore: number
  dueAt: string | null; alsoWith: string | null; need: number; votes: { by: string; decision: string; at: string }[]
}
interface Past {
  id: string; runId: string; nodeId: string; workflow: string; question: string; customer: string | null; decision: string | null; changes: Record<string, unknown> | null
  comment: string | null; answeredBy: string | null; askedAt: string; answeredAt: string | null; waitedMs: number | null; corrected: boolean
  reuse: { usedLater: number; memoriesMade: number; memoriesApproved: number; memoryUses: number }
}

const DEFAULT_SLA_HOURS = 24
const REASONS = ['Wrong customer', 'Not what the workflow is for', 'Information is missing', 'Looks like a duplicate']

const isObj = (v: unknown): v is Record<string, any> => v !== null && typeof v === 'object' && !Array.isArray(v)
const approveOf = (o: string[]) => o.find((x) => /^(approv|accept|yes|ok)/i.test(x)) ?? o[0]
const rejectOf = (o: string[]) => o.find((x) => /^(reject|deny|decline|no\b)/i.test(x)) ?? o.find((x) => x !== approveOf(o))
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const VERB: Record<string, string> = { approved: 'Approve', rejected: 'Reject' }
const verb = (s: string) => VERB[s] ?? cap(s)

interface Row { path: string[]; key: string; value: unknown; confidence?: number; missing?: boolean }
/** The result as rows a person can read and change: one per field. A `fields` object (document intake) is opened one level. */
function rowsOf(data: any): { rows: Row[]; overall?: number; rest: [string, unknown][] } {
  if (!isObj(data)) return { rows: [], rest: [] }
  const conf = data.confidence
  const overall = typeof conf === 'number' ? conf : undefined
  const cmap = isObj(conf) ? (conf as Record<string, number>) : {}
  const missing: string[] = Array.isArray(data.missing) ? data.missing : []
  const rows: Row[] = []
  const rest: [string, unknown][] = []
  for (const [k, v] of Object.entries(data)) {
    if (k === 'confidence' || k === 'missing') continue
    if (k === 'fields' && isObj(v)) {
      for (const [fk, fv] of Object.entries(v)) rows.push({ path: ['fields', fk], key: fk, value: fv, confidence: cmap[fk], missing: missing.includes(fk) })
    } else rows.push({ path: [k], key: k, value: v, confidence: cmap[k], missing: missing.includes(k) })
  }
  return { rows, overall, rest }
}
const asText = (v: unknown) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v))
const fromText = (orig: unknown, t: string): { ok: boolean; value: unknown } => {
  if (typeof orig === 'number') return t.trim() !== '' && !Number.isNaN(Number(t)) ? { ok: true, value: Number(t) } : { ok: false, value: orig }
  if (typeof orig === 'boolean') return { ok: true, value: t === 'true' }
  if (orig !== null && typeof orig === 'object') { try { return { ok: true, value: JSON.parse(t) } } catch { return { ok: false, value: orig } } }
  return { ok: true, value: t }
}

/** `linked`: the review a message pointed at (`#/review/<id>`). */
export function Review({ linked }: { linked?: string }) {
  const [tab, setTab] = useState<'queue' | 'history'>('queue')
  const q = useGet<Item[]>('/v1/reviews', { every: 5000 })
  const rules = useGet<any[]>('/v1/alert-rules')
  const sla = (rules.data ?? []).find((r) => r.type === 'review_waiting' && r.enabled)?.params?.hours ?? (rules.data ?? []).find((r) => r.type === 'review_waiting')?.config?.hours ?? DEFAULT_SLA_HOURS
  const slaHours = Number(sla) > 0 ? Number(sla) : DEFAULT_SLA_HOURS
  const [gone, setGone] = useState<Set<string>>(new Set())
  const items = (q.data ?? []).filter((x) => !gone.has(x.id))
  // a new link while this screen is open: the list in hand may be older than the review it points at
  useEffect(() => { if (linked) q.reload() }, [linked])
  // a link to a review that is over must not fall through to another item with a live Approve button
  const over = !!linked && !!q.data && !gone.has(linked) && !items.some((x) => x.id === linked)
  return (
    <>
      <PageHead title="Review queue" sub={"Look at the original and what the system understood, then approve it, fix it or reject it with a reason. Each answer is for one item only."}>
        <Tabs label="Review views" value={tab} onChange={setTab} tabs={[['queue', `Waiting${q.data ? ` (${items.length})` : ''}`], ['history', 'Answered']]} />
      </PageHead>
      {tab !== 'queue' ? <History /> : over ? (
        <section className="card"><EmptyState title="This review is not waiting any more" action={<a href="#/review"><button>Show what is waiting</button></a>}>It was already answered, or its run was stopped. Nothing is needed from you.</EmptyState></section>
      ) : <Queue state={q} items={items} linked={linked} slaHours={slaHours} slaIsDefault={!rules.data?.some((r) => r.type === 'review_waiting')} onAnswered={(id) => { setGone((g) => new Set(g).add(id)); if (linked) location.hash = '#/review' }} />}
    </>
  )
}

function Queue({ state, items, linked, slaHours, slaIsDefault, onAnswered }: { state: { data: Item[] | undefined; error?: string; reload: () => void }; items: Item[]; linked?: string; slaHours: number; slaIsDefault: boolean; onAnswered: (id: string) => void }) {
  const narrow = useNarrow(900)
  const [sel, setSel] = useState<string | undefined>(linked)
  useEffect(() => { if (linked) setSel(linked) }, [linked])
  const [order, setOrder] = useState<'oldest' | 'workflow'>('oldest')
  const [wf, setWf] = useState('')
  const [now, setNow] = useState(Date.now())
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(id) }, [])
  const shown = useMemo(() => items.filter((i) => !wf || i.workflow === wf).sort((a, b) => (order === 'workflow' ? a.workflow.localeCompare(b.workflow) || a.askedAt.localeCompare(b.askedAt) : a.askedAt.localeCompare(b.askedAt))), [items, wf, order])
  const idx = Math.max(0, shown.findIndex((i) => i.id === sel))
  const cur = shown[idx]
  useEffect(() => { if (shown.length && !shown.some((i) => i.id === sel)) setSel(shown[0].id) }, [shown, sel])
  const move = (by: number) => { const n = shown[Math.min(shown.length - 1, Math.max(0, idx + by))]; if (n) setSel(n.id) }
  const overdue = shown.filter((i) => now - new Date(i.askedAt).getTime() > slaHours * 3600e3).length
  const workflows = [...new Set(items.map((i) => i.workflow))]
  const advance = (id: string) => { const next = shown[idx + 1] ?? shown[idx - 1]; onAnswered(id); setSel(next && next.id !== id ? next.id : undefined) }

  if (state.error && !state.data) return <section className="card"><ErrorState what="the queue" error={state.error} retry={state.reload} /></section>
  if (!state.data) return <section className="card"><Skeleton rows={7} label="Loading the queue" /></section>
  if (items.length === 0) return <section className="card"><EmptyState title="Nothing is waiting for you" action={<><a href="#/runs"><button>See recent runs</button></a><a href="#/alerts"><button>Set a waiting time alert</button></a></>}>When a workflow reaches a Review box, the run stops there and shows up here with the original and what the system understood. You can change how long is too long under Alerts.</EmptyState></section>

  const list = (
    <nav className="rv-list" aria-label="Waiting items">
      <div className="rv-list-head">
        <span><b>{plural(shown.length, 'item')}</b> waiting{overdue ? <> · <Tag tone="b">{overdue} overdue</Tag></> : null}</span>
        <span className="row">
          {workflows.length > 1 && <select aria-label="Workflow" value={wf} onChange={(e) => setWf(e.target.value)} style={{ width: 'auto', minHeight: 32 }}><option value="">All workflows</option>{workflows.map((w) => <option key={w}>{w}</option>)}</select>}
          <select aria-label="Order" value={order} onChange={(e) => setOrder(e.target.value as any)} style={{ width: 'auto', minHeight: 32 }}><option value="oldest">Oldest first</option><option value="workflow">By workflow</option></select>
        </span>
      </div>
      <ul>
        {shown.map((i, n) => {
          const waited = now - new Date(i.askedAt).getTime()
          const late = waited > slaHours * 3600e3
          return (
            <li key={i.id}>
              <button className="rv-item" aria-current={i.id === cur?.id ? 'true' : undefined} onClick={() => setSel(i.id)} aria-label={`${n + 1} of ${shown.length}: ${i.question}. Waiting ${dur(waited)}${late ? ', overdue' : ''}`}>
                <span className="rv-item-q op-ellipsis">{i.question}</span>
                <span className="small muted op-ellipsis">{i.workflow}{i.customer ? ` · ${i.customer}` : ''}</span>
                <span className="row small"><Tag tone={late ? 'b' : waited > slaHours * 3600e3 * 0.75 ? 'w' : 'n'}>{late ? `Overdue by ${dur(waited - slaHours * 3600e3)}` : `Waiting ${dur(waited)}`}</Tag></span>
              </button>
            </li>
          )
        })}
      </ul>
    </nav>
  )

  return (
    <div className="rv">
      {narrow ? <details className="card rv-narrow"><summary><b>Queue</b> · item {idx + 1} of {shown.length}</summary>{list}</details> : <div className="card flush">{list}</div>}
      {cur ? <Detail key={cur.id} item={cur} index={idx} count={shown.length} slaHours={slaHours} slaIsDefault={slaIsDefault} now={now} onMove={move} onDone={() => advance(cur.id)} onVoted={state.reload} /> : <section className="card"><EmptyState title="Nothing matches this workflow" /></section>}
    </div>
  )
}

function Detail({ item, index, count, slaHours, slaIsDefault, now, onMove, onDone, onVoted }: { item: Item; index: number; count: number; slaHours: number; slaIsDefault: boolean; now: number; onMove: (by: number) => void; onDone: () => void; onVoted: () => void }) {
  const { rows, overall } = useMemo(() => rowsOf(item.data), [item.data])
  const options = item.options?.length ? item.options : ['approved', 'rejected']
  const approve = approveOf(options)
  const reject = rejectOf(options)
  const others = options.filter((o) => o !== approve && o !== reject)
  const [mode, setMode] = useState<'view' | 'edit' | 'reject'>('view')
  const [text, setText] = useState<Record<string, string>>({})
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [armed, setArmed] = useState(false)
  const reasonRef = useRef<HTMLTextAreaElement>(null)
  // a short pause after an item opens, so a key pressed for the last item cannot answer this one
  useEffect(() => { const id = setTimeout(() => setArmed(true), 500); return () => clearTimeout(id) }, [])
  const waited = now - new Date(item.askedAt).getTime()
  const late = waited > slaHours * 3600e3

  const edits = useMemo(() => {
    const changes: Record<string, unknown> = {}
    const bad: string[] = []
    const names: string[] = []
    for (const r of rows) {
      const k = r.path.join('.')
      if (!(k in text)) continue
      const parsed = fromText(r.value, text[k])
      if (!parsed.ok) { bad.push(r.key); continue }
      if (JSON.stringify(parsed.value) === JSON.stringify(r.value)) continue
      names.push(r.key)
      if (r.path.length === 1) changes[r.path[0]] = parsed.value
      else changes.fields = { ...(changes.fields as object ?? item.data.fields), [r.path[1]]: parsed.value }
    }
    return { changes, bad, names }
  }, [text, rows, item.data])
  const changed = Object.keys(edits.changes).length > 0

  const send = async (decision: string, extra: { changes?: Record<string, unknown>; comment?: string } = {}) => {
    if (busy || !armed) return
    setBusy(true)
    try {
      const r = await POST<{ left?: number }>(`/v1/reviews/${item.id}/answer`, { decision, ...(extra.changes && Object.keys(extra.changes).length ? { changes: extra.changes } : {}), ...(extra.comment ? { comment: extra.comment } : {}) })
      if (r.left) {
        toast(`Your yes is counted. ${r.left === 1 ? 'One more person has' : `${r.left} more people have`} to approve.`)
        setBusy(false)
        onVoted()
        return
      }
      toast(`${cap(decision)}${extra.changes && Object.keys(extra.changes).length ? ' with your changes' : ''}: ${item.question.slice(0, 60)}. The run carries on.`)
      onDone()
    } catch (e) {
      toast((e as Error).message, true)
      setBusy(false)
    }
  }
  useShortcuts({
    j: () => onMove(1), k: () => onMove(-1), arrowdown: () => onMove(1), arrowup: () => onMove(-1),
    a: () => mode === 'view' && approve && void send(approve),
    e: () => { if (item.need === 1) setMode('edit') },
    r: () => { setMode('reject'); setTimeout(() => reasonRef.current?.focus(), 0) },
    escape: () => setMode('view'),
  }, !busy)

  return (
    <section className="card rv-detail" aria-label={item.question}>
      <header className="rv-head">
        <div className="col" style={{ gap: 2 }}>
          <h2 className="op-wrap">{item.question}</h2>
          {item.alsoWith && <span className="small">Nobody answered in time. Now also with: {item.alsoWith}</span>}
          {item.need > 1 && <span className="small">{item.votes.length} of {item.need} people said yes{item.votes.length > 0 && <>: <b className="op-wrap">{item.votes.map((v) => v.by).join(', ')}</b></>}</span>}
          <span className="small muted">{item.workflow} · box {item.nodeId}{item.customer ? ` · for ${item.customer}` : ''}{item.trigger ? ` · started by ${item.trigger}` : ''}</span>
        </div>
        <div className="col" style={{ gap: 2, alignItems: 'flex-end' }}>
          <Tag tone={late ? 'b' : 'n'}>{late ? `Overdue by ${dur(waited - slaHours * 3600e3)}` : `Waiting ${dur(waited)}`}</Tag>
          <span className="small muted" title={exact(item.askedAt)}>Asked {ago(item.askedAt)}. Target {slaHours} h{slaIsDefault ? ' (the default, change it under Alerts)' : ''}.</span>
          {item.dueAt && <span className="small">Answer before {exact(item.dueAt)}</span>}
          <Meter value={waited} max={slaHours * 3600e3} label={`Waited ${dur(waited)} of the ${slaHours} hour target`} warnAt={0.75} />
        </div>
      </header>

      <div className="rv-panes">
        <div className="rv-pane"><h3>The original</h3><Source value={item.source} /></div>
        <div className="rv-pane">
          <div className="row" style={{ justifyContent: 'space-between' }}><h3>What the system understood</h3>{overall !== undefined && <span className="row small"><Meter value={overall} label={`Overall confidence ${Math.round(overall * 100)} percent`} warnAt={0} tone={overall >= 0.8 ? 'g' : overall >= 0.5 ? 'w' : 'b'} /><b className="op-num">{Math.round(overall * 100)}% sure</b></span>}</div>
          {rows.length === 0 ? <Readable value={item.data} title="Result" /> : (
            <ul className="rv-fields" aria-label="Fields of the result">
              {rows.map((r) => {
                const k = r.path.join('.')
                const editing = mode === 'edit'
                const edited = r.key !== undefined && edits.names.includes(r.key)
                const complex = r.value !== null && typeof r.value === 'object'
                const id = `f-${item.id}-${k}`
                return (
                  <li key={k} data-edited={edited} data-missing={r.missing}>
                    <label htmlFor={id} className="rv-key" title={r.key}>{labelOf(r.key)}</label>
                    <span className="rv-val">
                      {editing ? (typeof r.value === 'boolean' ? <select id={id} value={text[k] ?? String(r.value)} onChange={(e) => setText({ ...text, [k]: e.target.value })}><option value="true">true</option><option value="false">false</option></select>
                        : complex || String(r.value ?? '').length > 80 ? <textarea id={id} className="mono" rows={Math.min(8, asText(r.value).split('\n').length + 1)} value={text[k] ?? asText(r.value)} onChange={(e) => setText({ ...text, [k]: e.target.value })} aria-invalid={edits.bad.includes(r.key)} />
                        : <input id={id} type={typeof r.value === 'number' ? 'number' : 'text'} step="any" value={text[k] ?? asText(r.value)} onChange={(e) => setText({ ...text, [k]: e.target.value })} aria-invalid={edits.bad.includes(r.key)} />)
                        : complex ? <Readable plain value={r.value} /> : <span id={id} className="op-wrap">{r.missing && (r.value === null || r.value === '' || r.value === undefined) ? <span className="muted">Not found in the original</span> : asText(r.value)}</span>}
                      {edited && <Tag tone="w">changed</Tag>}
                      {r.missing && <Tag tone="b">Missing</Tag>}
                    </span>
                    {r.confidence !== undefined && <span className="rv-conf" title={`${Math.round(r.confidence * 100)}% sure`}><Meter value={r.confidence} label={`Confidence for ${r.key}: ${Math.round(r.confidence * 100)} percent`} tone={r.confidence >= 0.8 ? 'g' : r.confidence >= 0.5 ? 'w' : 'b'} /><span className="small op-num">{Math.round(r.confidence * 100)}%</span></span>}
                  </li>
                )
              })}
            </ul>
          )}
          {rows.length > 0 && !rows.some((r) => r.confidence !== undefined) && overall === undefined && <p className="small muted">This box does not report how sure it is, so no confidence is shown.</p>}
          {item.correctionsBefore > 0 && <p className="small muted">People have corrected this box {plural(item.correctionsBefore, 'time')} before. See the answered tab for what they changed.</p>}
        </div>
      </div>

      {mode === 'reject' && (
        <div className="rv-reject" role="group" aria-label="Why reject">
          <label className="field">Why are you rejecting this? The reason is kept with the run.<textarea ref={reasonRef} rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="For example: the order is for a customer we do not serve." /></label>
          <div className="row">{REASONS.map((x) => <button key={x} className="sm" onClick={() => setReason(x)}>{x}</button>)}</div>
        </div>
      )}
      {edits.bad.length > 0 && <p className="small" role="alert" style={{ color: 'var(--bad)' }}>Check {edits.bad.join(', ')}: the value is not valid for that field.</p>}

      <footer className="rv-actions">
        <div className="row">
          {mode === 'view' && <>
            <button className="pri" disabled={busy || !armed} onClick={() => approve && send(approve)}>{busy ? <Spinner /> : <>{verb(approve ?? 'approved')} <kbd>A</kbd></>}</button>
            {rows.length > 0 && item.need === 1 && <button disabled={busy} onClick={() => setMode('edit')}>Change it <kbd>E</kbd></button>}
            {reject && <button disabled={busy} onClick={() => { setMode('reject'); setTimeout(() => reasonRef.current?.focus(), 0) }}>{verb(reject)} <kbd>R</kbd></button>}
            {others.map((o) => <button key={o} disabled={busy} onClick={() => send(o)}>{cap(o)}</button>)}
          </>}
          {mode === 'edit' && <>
            <button className="pri" disabled={busy || !armed || !changed || edits.bad.length > 0} onClick={() => approve && send(approve, { changes: edits.changes })}>{busy ? <Spinner /> : `${verb(approve ?? 'approved')} with my changes`}</button>
            <button disabled={busy} onClick={() => { setMode('view'); setText({}) }}>Cancel the change <kbd>Esc</kbd></button>
            {!changed && <span className="small muted">Change a field first.</span>}
          </>}
          {mode === 'reject' && reject && <>
            <button className="op-danger" disabled={busy || !armed || !reason.trim()} onClick={() => send(reject, { comment: reason.trim() })}>{busy ? <Spinner /> : `${verb(reject)} with this reason`}</button>
            <button disabled={busy} onClick={() => setMode('view')}>Cancel <kbd>Esc</kbd></button>
            {!reason.trim() && <span className="small muted">A reason is needed.</span>}
          </>}
        </div>
        <div className="row small muted">
          <button className="sm" onClick={() => onMove(-1)} disabled={index === 0} aria-label="Previous item">Previous <kbd>K</kbd></button>
          <span>{index + 1} of {count}</span>
          <button className="sm" onClick={() => onMove(1)} disabled={index >= count - 1} aria-label="Next item">Next <kbd>J</kbd></button>
          <a href={`#/runs/${item.runId}`}>Open the run</a>
        </div>
      </footer>
    </section>
  )
}

/** The original document or email. Email-like fields read as an email; anything else as labelled values. */
function Source({ value }: { value: any }) {
  if (value === null || value === undefined) return <p className="muted small">The run recorded no input, so there is no original to show.</p>
  if (!isObj(value)) return <Readable value={value} title="What came in" />
  const body = ['body', 'text', 'content', 'message', 'plain'].find((k) => typeof value[k] === 'string')
  const head = ['from', 'to', 'subject', 'date', 'customer'].filter((k) => typeof value[k] === 'string')
  const others = Object.entries(value).filter(([k, v]) => k !== body && !head.includes(k) && v !== null && v !== undefined)
  return (
    <div className="col" style={{ gap: 'var(--s3)' }}>
      {head.length > 0 && <dl className="op-kv">{head.map((k) => <><dt key={`${k}-t`}>{cap(k)}</dt><dd key={`${k}-d`}>{value[k]}</dd></>)}</dl>}
      {body && <div className="rv-body" tabIndex={0} role="region" aria-label="Original text">{value[body]}</div>}
      {others.length > 0 && (body || head.length ? <details><summary className="small">Other details ({others.length})</summary><Readable plain value={Object.fromEntries(others)} /></details> : <Readable value={value} title="What came in" />)}
    </div>
  )
}

// ---- answered --------------------------------------------------------------------------------------------------

function History() {
  const [only, setOnly] = useState<'all' | 'corrected' | 'rejected'>('all')
  return <Answered key={only} only={only} setOnly={setOnly} />
}

function Answered({ only, setOnly }: { only: 'all' | 'corrected' | 'rejected'; setOnly: (v: 'all' | 'corrected' | 'rejected') => void }) {
  const h = usePaged<Past>(`/v1/reviews/history${only === 'all' ? '' : `?show=${only}`}`, (x) => x.answeredAt ?? '')
  const [open, setOpen] = useState<string>()
  const rows = h.rows ?? []
  return (
    <Section flush title="Answered" hint="What people decided, what they changed, and whether a correction came back into use. A correction helps later runs once it becomes an approved memory.">
      <div style={{ padding: '0 var(--s4)' }}><Segmented label="Show" value={only} onChange={setOnly} options={[{ value: 'all', label: 'All' }, { value: 'corrected', label: 'Corrected' }, { value: 'rejected', label: 'Rejected' }]} /></div>
      <Async state={{ data: h.rows, error: h.error, reload: h.reload }} what="answered reviews" rows={6}>{() => rows.length === 0 ? <EmptyState title="Nothing here yet">Answered reviews appear here with who decided, how long it waited and what they changed.</EmptyState> : (
        <ul className="op-cards" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
          {rows.map((x) => (
            <li key={x.id}>
              <div className="op-rowcard">
                <span className="top"><span className="row"><StatusPill status={/reject/i.test(x.decision ?? '') ? 'failed' : 'finished'} label={cap(x.decision ?? 'answered')} />{x.corrected && <Tag tone="w">Corrected</Tag>}</span><span className="small muted" title={exact(x.answeredAt)}>{ago(x.answeredAt)}</span></span>
                <b className="op-wrap">{x.question}</b>
                <span className="meta"><span>{x.workflow}</span>{x.customer && <span>{x.customer}</span>}<span>by {x.answeredBy ?? 'unknown'}</span><span>waited {dur(x.waitedMs)}</span><a href={`#/runs/${x.runId}`}>Open the run</a></span>
                {x.comment && <span className="why">Reason: {x.comment}</span>}
                {x.corrected && x.changes && <><span className="why">Changed: {Object.entries(x.changes).map(([k, v]) => `${k} to ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('; ').slice(0, 200)}</span><Reuse past={x} open={open === x.id} onOpen={(o) => setOpen(o ? x.id : undefined)} onDone={h.reload} /></>}
              </div>
            </li>
          ))}
        </ul>
      )}</Async>
      <LoadMore list={h} />
    </Section>
  )
}

function Reuse({ past, open, onOpen, onDone }: { past: Past; open: boolean; onOpen: (o: boolean) => void; onDone: () => void }) {
  const r = past.reuse
  const [text, setText] = useState(`In ${past.workflow}, at the box ${past.nodeId}, a person corrected: ${Object.entries(past.changes ?? {}).map(([k, v]) => `${k} should be ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('; ')}.`.slice(0, 400))
  const [busy, setBusy] = useState(false)
  const add = async () => {
    setBusy(true)
    try { await POST('/v1/memories', { scope: 'workflow', scopeRef: past.workflow, text, sourceRunId: past.runId }); toast('Proposed as a memory. It is used only after you approve it on the Memory screen.'); onOpen(false); onDone() } catch (e) { toast((e as Error).message, true) } finally { setBusy(false) }
  }
  const reused = r.memoryUses > 0 || r.usedLater > 0
  return (
    <div className="col" style={{ gap: 'var(--s2)' }}>
      <span className="small">
        {reused ? <Tag tone="g">Reused {plural(Math.max(r.memoryUses, r.usedLater), 'time')} since</Tag> : r.memoriesApproved ? <Tag>Approved as a memory, not used yet</Tag> : r.memoriesMade ? <Tag tone="w">Proposed as a memory, waiting for approval</Tag> : <Tag>Not reused yet</Tag>}
        {!r.memoriesMade && !open && <> <button className="sm" onClick={() => onOpen(true)}>Make it a memory</button></>}
      </span>
      {open && (
        <div className="col" style={{ gap: 'var(--s2)' }}>
          <label className="field">What should the agents remember? You approve it on the Memory screen before any prompt uses it.<textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} /></label>
          <div className="row"><button className="sm pri" disabled={busy || !text.trim()} onClick={add}>{busy ? <Spinner /> : 'Propose the memory'}</button><button className="sm" onClick={() => onOpen(false)}>Cancel</button></div>
        </div>
      )}
    </div>
  )
}

void short
