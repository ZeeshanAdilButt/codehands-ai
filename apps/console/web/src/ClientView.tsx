import { Fragment, useContext, useState } from 'react'
import { Guest, POST, go, useGet, when } from './api'
import { Button, DataTable, EmptyState, Field, InlineError, Input, LinkButton, Loading, Notice, PageHeader, confirmDialog, toast, type Column } from './ui'
import { People } from './People'
import { LoadMore, usePaged } from './paged'
import { BarChart, HBars, ScrollTable, StatusPill, ago, exact, plural } from './operate-ui'
import { rows } from './client-rows'

/** The state of a run or a step in the client's words, drawn as everywhere else: only trouble and what waits for them has a colour. */
const STATE: Record<string, [string, string]> = { working: ['running', 'Working'], 'needs-you': ['waiting', 'Needs you'], done: ['finished', 'Done'], problem: ['failed', 'Problem'], stopped: ['cancelled', 'Stopped'] }
const State = ({ of }: { of: string }) => <StatusPill status={STATE[of]?.[0] ?? of} label={STATE[of]?.[1] ?? of} />
export const usd = (n: number) => !n ? '$0' : n < 0.0001 ? 'under $0.0001' : `$${(n ?? 0).toFixed(n < 1 ? 4 : 2)}`

/** What a client sees: status, runs, the questions waiting for them, and costs. No code, prompts or wiring. */
export function ClientHome({ tab, id, admin, workspace }: { tab: string; id?: string; admin?: boolean; workspace: string }) {
  const t = tab === 'runs' || tab === 'review' || tab === 'costs' || (tab === 'people' && admin) ? tab : tab === 'cost' ? 'costs' : 'overview'
  return (
    <>
      {t === 'overview' && <Overview />}
      {t === 'runs' && (id ? <ClientRun id={id} admin={admin} /> : <ClientRuns />)}
      {t === 'review' && (id ? <LinkedReview id={id} admin={admin} /> : <ClientReviews />)}
      {t === 'costs' && <ClientCosts />}
      {t === 'people' && <People workspace={workspace} mine="client-admin" />}
    </>
  )
}

/** A result or the data of a review in words and tables, with the full data one click away. */
function Data({ value }: { value: unknown }) {
  const list = rows(value)
  const pairs = list.flatMap((r) => ('text' in r ? [r] : []))
  return (
    <>
      {pairs.length > 0 && <dl className="op-kv">{pairs.map((r) => <Fragment key={r.label}><dt>{r.label}</dt><dd className="op-wrap">{r.text}</dd></Fragment>)}</dl>}
      {list.map((r) => ('table' in r ? (
        <div key={r.label} className="col" style={{ gap: 'var(--s1)' }}>
          <b className="small">{r.label}</b>
          <ScrollTable label={r.label}><table><thead><tr>{r.columns.map((c) => <th key={c} scope="col">{c}</th>)}</tr></thead><tbody>{r.table.map((line, i) => <tr key={i}>{line.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody></table></ScrollTable>
        </div>
      ) : null))}
      {value !== null && value !== undefined && <details><summary className="small muted">Show the full data</summary><pre className="json" tabIndex={0}>{JSON.stringify(value, null, 2)}</pre></details>}
    </>
  )
}

function Overview() {
  const o = useGet<any>('/v1/client/overview', { every: 6000 })
  if (!o.data) return <><PageHeader title="Overview" description={null} />{o.error ? <InlineError title="Could not load your overview" message={o.error} onRetry={o.reload} /> : <Loading what="your overview" />}</>
  const list = o.data.workflows as any[]
  const waiting = o.data.openReviews as number
  const sum = (k: string) => list.reduce((a, w) => a + w.last7Days[k], 0)
  const runs = sum('runs')
  const says = `${runs === 0 ? 'Nothing ran in the last 7 days.' : `${sum('done')} of ${plural(runs, 'run')} done in the last 7 days${sum('problems') ? `, ${sum('problems')} with a problem` : ''}.`}`
  return (
    <>
      <PageHeader title="Overview" description={says} actions={waiting > 0 ? <LinkButton variant="primary" href="#/review">{waiting === 1 ? 'One thing waits for you' : `${waiting} things wait for you`}</LinkButton> : undefined} />
      {list.length === 0 ? <EmptyState title="Nothing is live yet">Your agency will tell you when the first automation starts.</EmptyState> : (
        <section className="card flush">
          <div className="card-head pad"><h2>Your automations</h2></div>
          <ul className="ql">
            {list.map((w) => {
              const d = w.last7Days
              return (
                <li key={w.name}><div className="ql-row">
                  <span className="ql-what"><b>{w.name}</b><span className="small muted">{!w.live ? 'Not live. ' : ''}{d.lastRunAt ? <span title={exact(d.lastRunAt)}>Last run {ago(d.lastRunAt)}</span> : 'No runs yet'}</span></span>
                  <span className="ql-num" data-bad={d.problems > 0 || undefined}>{d.runs === 0 ? <span className="muted">No runs in 7 days</span> : <><span>{d.done} of {d.runs} done</span>{d.problems > 0 && <b className="small">{plural(d.problems, 'problem')}</b>}</>}</span>
                  <span className="op-num">{usd(d.costUsd)}</span>
                </div></li>
              )
            })}
          </ul>
        </section>
      )}
      {o.data.support && <p className="small muted op-wrap">Need help? Contact {o.data.support}</p>}
    </>
  )
}

function ClientRuns() {
  const r = usePaged<any>('/v1/client/runs', (x) => x.startedAt, { every: 5000 })
  const runCols: Column<any>[] = [
    { key: 'wf', header: 'Automation', primary: true, sort: (x) => x.workflow, cell: (x) => <b>{x.workflow}</b> },
    { key: 'state', header: 'State', sort: (x) => x.state, cell: (x) => <State of={x.state} /> },
    { key: 'for', header: 'For', secondary: true, cell: (x) => <span className="muted">{x.customer ?? ''}</span> },
    { key: 'at', header: 'Started', sort: (x) => x.startedAt, cell: (x) => <span className="muted" title={exact(x.startedAt)}>{ago(x.startedAt)}</span> },
    { key: 'cost', header: 'Cost', align: 'right', sort: (x) => x.costUsd, cell: (x) => usd(x.costUsd) },
  ]
  return (
    <>
      <PageHeader title="Runs" description="Everything that ran for you, newest first." />
      <section className="card flush">
        {!r.rows ? r.error ? <InlineError title="Could not load your runs" message={r.error} onRetry={r.reload} /> : <Loading what="your runs" /> : (
          <DataTable caption="Your runs" columns={runCols} rows={r.rows} rowKey={(x) => x.id} rowHref={(x) => `#/runs/${x.id}`}
            empty={<EmptyState title="No runs yet">When one of your automations runs, it shows up here with its result and what it cost.</EmptyState>} />
        )}
        <LoadMore list={r} />
      </section>
    </>
  )
}

function ClientRun({ id, admin }: { id: string; admin?: boolean }) {
  const r = useGet<any>(`/v1/client/runs/${id}`, { every: 4000 })
  if (!r.data) return <><PageHeader title="Run" breadcrumbs={[{ label: 'Runs', href: '#/runs' }]} />{r.error ? <InlineError title="Could not load this run" message={r.error} onRetry={r.reload} /> : <Loading what="the run" />}</>
  const d = r.data
  const stop = async () => {
    if (!(await confirmDialog({ title: 'Stop this run?', body: <p>It will not continue and cannot be started again from here. What it already did is kept.</p>, confirmLabel: 'Stop the run', tone: 'danger' }))) return
    try {
      const res = await POST<{ cancelled: boolean }>(`/v1/runs/${id}/cancel`)
      toast(res.cancelled ? 'The run was stopped.' : 'This run had already ended, so there was nothing to stop.')
      r.reload()
    } catch (e) {
      toast((e as Error).message, true)
    }
  }
  return (
    <>
      <PageHeader title={d.workflow} breadcrumbs={[{ label: 'Runs', href: '#/runs' }, { label: d.workflow }]} description={`Started ${when(d.startedAt)}${d.finishedAt ? `, finished ${when(d.finishedAt)}` : ''}`} actions={<><State of={d.state} />{admin && (d.state === 'working' || d.state === 'needs-you') && <Button onClick={() => void stop()}>Stop this run</Button>}</>} />
      {d.note && <Notice>{d.note}{d.support ? <> Need help? Contact {d.support}</> : null}</Notice>}
      {d.reviews.filter((rv: any) => rv.state === 'open').map((rv: any) => <ReviewCard key={rv.id} review={rv} onDone={r.reload} />)}
      {d.result && <section className="card"><h2>Result</h2><Data value={d.result} /></section>}
      <section className="card flush">
        <div className="card-head pad"><h2>Steps</h2></div>
        <ol className="ql">{d.steps.map((s: any, i: number) => <li key={i}><div className="ql-row"><span className="ql-what">{s.name}</span><State of={s.state} /></div></li>)}</ol>
      </section>
      {d.reviews.filter((rv: any) => rv.state !== 'open').map((rv: any) => <ReviewCard key={rv.id} review={rv} onDone={r.reload} />)}
    </>
  )
}

function ReviewCard({ review, onDone }: { review: any; onDone: () => void }) {
  const [comment, setComment] = useState('')
  const [busy, setBusy] = useState(false)
  const guest = useContext(Guest)
  const answer = async (decision: 'approved' | 'rejected') => {
    if (decision === 'rejected' && !(await confirmDialog({ title: 'Reject this?', body: <p>The automation will treat it as rejected. This cannot be undone.</p>, confirmLabel: 'Reject', tone: 'danger' }))) return
    setBusy(true)
    try {
      const r = await POST<{ left?: number }>(`/v1/reviews/${review.id}/answer`, { decision, comment: comment || undefined })
      toast(r.left ? 'Your yes is counted. One more person has to approve.' : decision === 'approved' ? 'Approved. The automation continues.' : 'Rejected.')
      onDone()
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="card">
      <div className="col" style={{ gap: 2 }}><h2>{review.question}</h2><span className="small muted">{review.step}</span></div>
      {review.state === 'open' && review.alsoWith && <p className="small">Nobody answered in time. Now also with: {review.alsoWith}</p>}
      {review.state === 'open' && review.dueAt && <p className="small">Answer before {when(review.dueAt)}.</p>}
      {review.state === 'open' && review.need > 1 && <p className="small">{review.votes.length} of {review.need} people said yes{review.votes.length ? `: ${review.votes.map((v: any) => v.by).join(', ')}` : ''}.</p>}
      {review.data !== undefined && review.data !== null && <Data value={review.data} />}
      {review.state === 'open' && guest ? <Notice>Here a person approves or rejects, and the automation carries on. A guest can look, but not answer.</Notice> : review.state === 'open' ? (
        <>
          <Field label="A note" optional className="measure"><Input type="text" value={comment} onChange={(e) => setComment(e.target.value)} /></Field>
          <div className="row"><Button variant="primary" disabled={busy} onClick={() => answer('approved')}>Approve</Button><Button disabled={busy} onClick={() => answer('rejected')}>Reject</Button></div>
        </>
      ) : review.answeredAt ? <span className="small muted">Answered by {review.answeredBy} on {when(review.answeredAt)}</span> : <span className="small muted">{review.state === 'expired' ? 'Nobody answered in time, so the automation went on without an answer.' : 'The run ended before anyone answered.'}</span>}
    </section>
  )
}

/** The review a message pointed at (`#/review/<id>`): its run, where it is answered. */
function LinkedReview({ id, admin }: { id: string; admin?: boolean }) {
  const r = useGet<{ runId: string; status: string }>(`/v1/reviews/${id}`)
  if (!r.data) return r.error ? <EmptyState title="This review was not found" action={<LinkButton href="#/review">Show what is waiting</LinkButton>} /> : <Loading />
  if (r.data.status === 'cancelled') return <EmptyState title="This review is not waiting any more" action={<LinkButton href="#/review">Show what is waiting</LinkButton>} />
  return <ClientRun id={r.data.runId} admin={admin} />
}

function ClientReviews() {
  const q = useGet<any[]>('/v1/reviews', { every: 5000 })
  const [open, setOpen] = useState<string>()
  const guest = useContext(Guest)
  return (
    <>
      <PageHeader title="Waiting for you" description={!q.data ? null : q.data.length === 0 ? 'You are up to date.' : `${plural(q.data.length, 'question')} the automation could not settle alone.`} />
      {!q.data ? q.error ? <InlineError title="Could not load what is waiting" message={q.error} onRetry={q.reload} /> : <Loading /> : q.data.length === 0 ? <EmptyState title="Nothing is waiting">When an automation needs a decision from you, it shows up here.</EmptyState> : (
        <ul className="ql">
          {q.data.map((rv: any) => (
            <li key={rv.id}>
              <div className="ql-row">
                <span className="ql-what"><b>{rv.question}</b><span className="small muted">{rv.customer ? `${rv.customer}, ` : ''}{rv.workflow}{rv.askedAt && <span title={exact(rv.askedAt)}>, asked {ago(rv.askedAt)}</span>}</span></span>
                <span className="row"><Button size="sm" variant="quiet" aria-expanded={open === rv.id} onClick={() => setOpen(open === rv.id ? undefined : rv.id)}>{open === rv.id ? 'Hide the details' : 'Show the details'}</Button><LinkButton size="sm" href={`#/runs/${rv.runId}`}>{guest ? 'Open the run' : 'Open the run to answer'}</LinkButton></span>
              </div>
              {open === rv.id && <div className="ql-more"><Data value={rv.data} /></div>}
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

function ClientCosts() {
  const c = useGet<any>('/v1/client/costs?days=30')
  if (!c.data) return <><PageHeader title="Costs" description={null} />{c.error ? <InlineError title="Could not load the costs" message={c.error} onRetry={c.reload} /> : <Loading what="costs" />}</>
  const today = c.data.today
  return (
    <>
      <PageHeader title="Costs" description={`${usd(c.data.totalUsd)} in the last ${c.data.days} days. Today ${usd(today.costUsd)} for ${plural(today.runs, 'run')}${today.dailyLimitUsd ? `, of a daily limit of ${usd(today.dailyLimitUsd)}` : ''}.`} />
      <section className="card"><h2>Per day</h2><BarChart title="Cost per day" yLabel="Dollars spent per day" data={c.data.daily.map((d: any) => ({ label: d.day, value: d.costUsd }))} format={usd} /></section>
      {c.data.byWorkflow.length > 0 && <section className="card"><h2>By automation</h2><HBars label="Cost by automation" rows={c.data.byWorkflow.map((w: any) => ({ key: w.workflow, label: w.workflow, sub: plural(w.runs, 'run'), value: w.costUsd }))} format={usd} /></section>}
    </>
  )
}
