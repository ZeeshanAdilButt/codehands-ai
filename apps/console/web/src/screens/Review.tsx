import { useEffect, useMemo, useState } from 'react'
import { POST, useGet } from '../api'
import { LoadMore, usePaged } from '../paged'
import { PageHead, Spinner, Tabs, toast } from '../ui'
import { inWords, labelOf } from '../readable-value'
import { originalOf, titleOf } from '../review-fields'
import { ReviewDetail, cap, type Item } from './ReviewDetail'
import { playgroundLink } from './Playground'
import { Async, EmptyState, ErrorState, Section, Segmented, Skeleton, StatusPill, Tag, ago, diffJson, dur, exact, plural, useNarrow } from '../operate-ui'
import { useWorkflowNames } from '../workflow-names'

interface Past {
  id: string; runId: string; nodeId: string; workflow: string; question: string; customer: string | null; decision: string | null; changes: Record<string, unknown> | null
  comment: string | null; answeredBy: string | null; askedAt: string; answeredAt: string | null; waitedMs: number | null; corrected: boolean; data: any; source: unknown
  reuse: { usedLater: number; memoriesMade: number; memoriesApproved: number; memoryUses: number }
}

const DEFAULT_SLA_HOURS = 24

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
  const late = items.filter((i) => Date.now() - new Date(i.askedAt).getTime() > slaHours * 3600e3).length
  // a link to a review that is over must not fall through to another item with a live Approve button
  const over = !!linked && !!q.data && !gone.has(linked) && !items.some((x) => x.id === linked)
  return (
    <>
      <PageHead title="Review" sub={!q.data ? 'Loading what waits for you' : items.length === 0 ? 'Nothing waits for you.' : <>{items.length === 1 ? '1 waits' : `${items.length} wait`} for you{late ? <>, <span style={{ color: 'var(--bad)' }}>{late} longer than {slaHours} h</span></> : ''}.</>}>
        <Tabs label="Review views" value={tab} onChange={setTab} tabs={[['queue', 'Waiting'], ['history', 'Answered']]} />
      </PageHead>
      {tab !== 'queue' ? <History /> : over ? (
        <section className="card"><EmptyState title="This review is not waiting any more" action={<a href="#/review"><button>Show what is waiting</button></a>}>It was already answered, or its run was stopped. Nothing is needed from you.</EmptyState></section>
      ) : <Queue state={q} items={items} linked={linked} slaHours={slaHours} slaIsDefault={!rules.data?.some((r) => r.type === 'review_waiting')} onAnswered={(id) => { setGone((g) => new Set(g).add(id)); if (linked) location.hash = '#/review' }} />}
    </>
  )
}

function Queue({ state, items, linked, slaHours, slaIsDefault, onAnswered }: { state: { data: Item[] | undefined; error?: string; reload: () => void }; items: Item[]; linked?: string; slaHours: number; slaIsDefault: boolean; onAnswered: (id: string) => void }) {
  const { nameOf } = useWorkflowNames()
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
  const workflows = [...new Set(items.map((i) => i.workflow))]
  const advance = (id: string) => { const next = shown[idx + 1] ?? shown[idx - 1]; onAnswered(id); setSel(next && next.id !== id ? next.id : undefined) }

  if (state.error && !state.data) return <section className="card"><ErrorState what="the queue" error={state.error} retry={state.reload} /></section>
  if (!state.data) return <section className="card"><Skeleton rows={7} label="Loading the queue" /></section>
  if (items.length === 0) return <section className="card"><EmptyState title="Nothing is waiting for you" action={<><a href="#/runs"><button>See recent runs</button></a><a href="#/alerts"><button>Set a waiting time alert</button></a></>}>When a run needs a person it stops and shows up here, with the original beside what the system understood.</EmptyState></section>

  const list = (
    <nav className="rv-list" aria-label="Waiting items">
      <div className="rv-list-head">
        <span className="row" style={{ gap: 'var(--s1)', flexWrap: 'nowrap' }}>
          {workflows.length > 1 && <select aria-label="Workflow" value={wf} onChange={(e) => setWf(e.target.value)} style={{ width: 'auto', minHeight: 32 }}><option value="">All workflows</option>{workflows.map((w) => <option key={w} value={w}>{nameOf(w)}</option>)}</select>}
          <select aria-label="Order" value={order} onChange={(e) => setOrder(e.target.value as any)} style={{ width: 'auto', minHeight: 32 }}><option value="oldest">Oldest first</option><option value="workflow">By workflow</option></select>
        </span>
      </div>
      <ul>
        {shown.map((i, n) => {
          const waited = now - new Date(i.askedAt).getTime()
          const late = waited > slaHours * 3600e3
          return (
            <li key={i.id}>
              <button className="rv-item" aria-current={i.id === cur?.id ? 'true' : undefined} onClick={() => setSel(i.id)} aria-label={`${n + 1} of ${shown.length}: ${titleOf(i.source, i.question)}, ${i.question}. Waiting ${dur(waited)}${late ? ', overdue' : ''}`}>
                <span className="rv-item-q op-ellipsis">{titleOf(i.source, i.question)}</span>
                <span className="rv-item-from op-ellipsis">{originalOf(i.source)?.from ?? i.customer ?? i.question}</span>
                <span className="rv-item-meta"><span className="op-ellipsis">{nameOf(i.workflow)}</span><span data-late={late || undefined}>{ago(i.askedAt, now)}</span></span>
              </button>
            </li>
          )
        })}
      </ul>
    </nav>
  )

  return (
    <div className="rv">
      {narrow ? <details className="rv-narrow"><summary><b>{idx + 1} of {shown.length}</b>, show the list</summary>{list}</details> : list}
      {cur ? <ReviewDetail key={cur.id} item={cur} index={idx} count={shown.length} slaHours={slaHours} slaIsDefault={slaIsDefault} now={now} onMove={move} onDone={() => advance(cur.id)} onVoted={state.reload} /> : <section className="card"><EmptyState title="Nothing matches this workflow" /></section>}
    </div>
  )
}

// ---- answered --------------------------------------------------------------------------------------------------

function History() {
  const [only, setOnly] = useState<'all' | 'corrected' | 'rejected'>('all')
  return <Answered key={only} only={only} setOnly={setOnly} />
}

function Answered({ only, setOnly }: { only: 'all' | 'corrected' | 'rejected'; setOnly: (v: 'all' | 'corrected' | 'rejected') => void }) {
  const { nameOf } = useWorkflowNames()
  const h = usePaged<Past>(`/v1/reviews/history${only === 'all' ? '' : `?show=${only}`}`, (x) => x.answeredAt ?? '')
  const [open, setOpen] = useState<string>()
  const rows = h.rows ?? []
  return (
    <Section flush>
      <div><Segmented label="Show" value={only} onChange={setOnly} options={[{ value: 'all', label: 'All' }, { value: 'corrected', label: 'Corrected' }, { value: 'rejected', label: 'Rejected' }]} /></div>
      <Async state={{ data: h.rows, error: h.error, reload: h.reload }} what="answered reviews" rows={6}>{() => rows.length === 0 ? <EmptyState title="Nothing here yet">Answered reviews appear here with who decided, how long it waited and what they changed.</EmptyState> : (
        <ul className="op-cards" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
          {rows.map((x) => (
            <li key={x.id}>
              <div className="op-rowcard">
                <span className="top"><span className="row"><StatusPill status={/reject/i.test(x.decision ?? '') ? 'failed' : 'finished'} label={cap(x.decision ?? 'answered')} />{x.corrected && <Tag tone="b">Negative feedback</Tag>}</span><span className="small muted" title={exact(x.answeredAt)}>{ago(x.answeredAt)}</span></span>
                <b className="op-wrap">{titleOf(x.source, x.question)}</b>
                <span className="meta"><span>{nameOf(x.workflow)}</span><span>{x.question}</span>{x.customer && <span>{x.customer}</span>}<span>by {x.answeredBy ?? 'unknown'}</span><span>waited {dur(x.waitedMs)}</span><a href={`#/runs/${x.runId}`}>Open the run</a></span>
                {x.comment && <span className="why">Reason: {x.comment}</span>}
                {x.corrected && x.changes && (
                  <div className="rv-was">
                    <Corrections before={x.data} after={x.changes} />
                    <a className="small" href={playgroundLink(x.workflow, { run: x.runId })}>Try a better prompt on this run</a>
                    <Reuse past={x} open={open === x.id} onOpen={(o) => setOpen(o ? x.id : undefined)} onDone={h.reload} />
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}</Async>
      <LoadMore list={h} />
    </Section>
  )
}

const PLACE = /\[(\d+)\]/g
/** What a person put right, value by value: what the workflow said, and what it should have said. */
function Corrections({ before, after }: { before: any; after: Record<string, unknown> }) {
  const [all, setAll] = useState(false)
  const rows = diffJson(Object.fromEntries(Object.keys(after).map((k) => [k, before?.[k]])), after).filter((c) => c.kind !== 'same')
  const show = (v: unknown) => (v === null || v === undefined || v === '' ? 'empty' : inWords(String(v)))
  return (
    <>
      <dl className="rv-fixes">
        {(all ? rows : rows.slice(0, 6)).map((c) => (
          <div key={c.path}><dt>{c.path.split('.').map((p) => labelOf(p.replace(PLACE, '')) + [...p.matchAll(PLACE)].map((m) => ` ${Number(m[1]) + 1}`).join('')).join(', ')}</dt><dd><s>{show(c.from)}</s><span>{c.kind === 'removed' ? 'taken out' : show(c.to)}</span></dd></div>
        ))}
      </dl>
      {rows.length > 6 && !all && <button className="sm quiet" onClick={() => setAll(true)}>Show all {rows.length}</button>}
    </>
  )
}

function Reuse({ past, open, onOpen, onDone }: { past: Past; open: boolean; onOpen: (o: boolean) => void; onDone: () => void }) {
  const r = past.reuse
  const [text, setText] = useState(`In ${past.workflow}, at the step ${past.nodeId}, a person corrected: ${Object.entries(past.changes ?? {}).map(([k, v]) => `${k} should be ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('; ')}.`.slice(0, 400))
  const [busy, setBusy] = useState(false)
  const add = async () => {
    setBusy(true)
    try { await POST('/v1/memories', { scope: 'workflow', scopeRef: past.workflow, text, sourceRunId: past.runId }); toast('Added as a note. It is used only after you approve it under Memory.'); onOpen(false); onDone() } catch (e) { toast((e as Error).message, true) } finally { setBusy(false) }
  }
  const reused = r.memoryUses > 0 || r.usedLater > 0
  return (
    <div className="col" style={{ gap: 'var(--s2)' }}>
      <span className="small">
        {reused ? <Tag tone="g">Reused {plural(Math.max(r.memoryUses, r.usedLater), 'time')} since</Tag> : r.memoriesApproved ? <Tag>Approved as a memory, not used yet</Tag> : r.memoriesMade ? <Tag tone="w">Proposed as a memory, waiting for approval</Tag> : <Tag>Not reused yet</Tag>}
        {!r.memoriesMade && !open && <> <button className="sm" onClick={() => onOpen(true)}>Make it a note</button></>}
      </span>
      {open && (
        <div className="col" style={{ gap: 'var(--s2)' }}>
          <label className="field">What should the agents remember? You approve it on the Memory screen before any prompt uses it.<textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} /></label>
          <div className="row"><button className="sm pri" disabled={busy || !text.trim()} onClick={add}>{busy ? <Spinner /> : 'Add the note'}</button><button className="sm" onClick={() => onOpen(false)}>Cancel</button></div>
        </div>
      )}
    </div>
  )
}
