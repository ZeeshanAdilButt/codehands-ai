import { Fragment, useContext, useState } from 'react'
import { Guest, POST, go, useGet, when } from './api'
import { Button, Card, Chip, DataTable, Empty, EmptyState, ErrorBox, Field, Input, Loading, Notice, PageHeader, confirmDialog, toast, type Column } from './ui'
import { People } from './People'
import { LoadMore, usePaged } from './paged'
import { ScrollTable } from './operate-ui'
import { rows } from './client-rows'

const STATE: Record<string, { label: string; tone?: 'a' | 'g' | 'w' | 'b' }> = {
  working: { label: 'Working', tone: 'a' },
  'needs-you': { label: 'Needs you', tone: 'w' },
  done: { label: 'Done', tone: 'g' },
  problem: { label: 'Problem', tone: 'b' },
  stopped: { label: 'Stopped' },
}
export const usd = (n: number) => `$${(n ?? 0).toFixed(n < 1 ? 4 : 2)}`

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
  if (!o.data) return o.error ? <ErrorBox error={o.error} onRetry={o.reload} /> : <Loading what="your overview" />
  return (
    <>
      <PageHeader title="Overview" description="How your automations did in the last 7 days." />
      {o.data.support && <p className="small muted op-wrap">Need help? Contact {o.data.support}</p>}
      {o.data.openReviews > 0 && <Notice tone="warn"><a href="#/review">{o.data.openReviews} {o.data.openReviews === 1 ? 'item is' : 'items are'} waiting for you.</a></Notice>}
      {o.data.workflows.length === 0 ? <section className="card"><Empty title="Nothing is live yet">Your agency will tell you when the first automation starts.</Empty></section> : (
        <div className="cards">
          {o.data.workflows.map((w: any) => (
            <section key={w.name} className="card">
              <div className="card-head"><h2>{w.name}</h2>{!w.live && <Chip>not live</Chip>}{w.last7Days.runs === 0 ? <Chip>no runs yet</Chip> : <Chip tone={w.last7Days.problems ? 'w' : 'g'}>{Math.round((w.last7Days.successRate ?? 1) * 100)}% done</Chip>}</div>
              <dl className="stats">
                <div><dt>Runs</dt><dd>{w.last7Days.runs}</dd></div>
                <div><dt>Done</dt><dd>{w.last7Days.done}</dd></div>
                <div><dt>Problems</dt><dd>{w.last7Days.problems}</dd></div>
                <div><dt>Cost</dt><dd>{usd(w.last7Days.costUsd)}</dd></div>
              </dl>
              <span className="small muted">Last run {when(w.last7Days.lastRunAt) || 'never'}</span>
            </section>
          ))}
        </div>
      )}
    </>
  )
}

function ClientRuns() {
  const r = usePaged<any>('/v1/client/runs', (x) => x.startedAt, { every: 5000 })
  const runCols: Column<any>[] = [
    { key: 'state', header: 'State', sort: (x) => x.state, cell: (x) => <Chip tone={STATE[x.state]?.tone}>{STATE[x.state]?.label ?? x.state}</Chip> },
    { key: 'wf', header: 'Automation', primary: true, sort: (x) => x.workflow, cell: (x) => x.workflow },
    { key: 'for', header: 'For', secondary: true, cell: (x) => <span className="muted">{x.customer ?? ''}</span> },
    { key: 'at', header: 'Started', sort: (x) => x.startedAt, cell: (x) => <span className="muted">{when(x.startedAt)}</span> },
    { key: 'cost', header: 'Cost', align: 'right', sort: (x) => x.costUsd, cell: (x) => usd(x.costUsd) },
  ]
  return (
    <>
      <PageHeader title="Runs" description="Everything that ran for you, newest first." />
      <Card flush>
        {!r.rows ? r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : <Loading what="your runs" /> : (
          <DataTable caption="Your runs" columns={runCols} rows={r.rows} rowKey={(x) => x.id} rowHref={(x) => `#/runs/${x.id}`}
            empty={<EmptyState icon="play" title="No runs yet">When one of your automations runs, it shows up here with its result and what it cost.</EmptyState>} />
        )}
        <LoadMore list={r} />
      </Card>
    </>
  )
}

function ClientRun({ id, admin }: { id: string; admin?: boolean }) {
  const r = useGet<any>(`/v1/client/runs/${id}`, { every: 4000 })
  if (!r.data) return r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : <Loading what="the run" />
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
      <PageHeader title={d.workflow} breadcrumbs={[{ label: 'Runs', href: '#/runs' }, { label: d.workflow }]} description={`Started ${when(d.startedAt)}${d.finishedAt ? `, finished ${when(d.finishedAt)}` : ''}`} actions={<><Chip tone={STATE[d.state]?.tone}>{STATE[d.state]?.label ?? d.state}</Chip>{admin && (d.state === 'working' || d.state === 'needs-you') && <Button variant="danger" onClick={() => void stop()}>Stop this run</Button>}</>} />
      {d.note && <Notice>{d.note}{d.support ? <> Need help? Contact {d.support}</> : null}</Notice>}
      <section className="card flush">
        <div className="list">{d.steps.map((s: any, i: number) => <div key={i} className="list-item"><b>{s.name}</b><Chip tone={s.state === 'done' ? 'g' : s.state === 'problem' ? 'b' : s.state === 'needs-you' ? 'w' : undefined}>{s.state === 'needs-you' ? 'needs you' : s.state}</Chip></div>)}</div>
      </section>
      {d.result && <section className="card"><h2>Result</h2><Data value={d.result} /></section>}
      {d.reviews.map((rv: any) => <ReviewCard key={rv.id} review={rv} onDone={r.reload} />)}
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
      <div className="card-head"><h2>{review.step}</h2><Chip tone={review.state === 'open' ? 'w' : review.answeredAt ? 'g' : undefined}>{review.state === 'open' ? 'waiting for you' : review.answeredAt ? 'answered' : 'not needed any more'}</Chip></div>
      <p>{review.question}</p>
      {review.state === 'open' && review.alsoWith && <p className="small">Nobody answered in time. Now also with: {review.alsoWith}</p>}
      {review.state === 'open' && review.dueAt && <p className="small">Answer before {when(review.dueAt)}.</p>}
      {review.state === 'open' && review.need > 1 && <p className="small">{review.votes.length} of {review.need} people said yes{review.votes.length ? `: ${review.votes.map((v: any) => v.by).join(', ')}` : ''}.</p>}
      {review.data !== undefined && review.data !== null && <Data value={review.data} />}
      {review.state === 'open' && guest ? <Notice>Here a person approves or rejects, and the automation carries on. A guest can look, but not answer.</Notice> : review.state === 'open' ? (
        <>
          <label className="field">A note (optional)<input type="text" value={comment} onChange={(e) => setComment(e.target.value)} /></label>
          <div className="row"><button className="pri" disabled={busy} onClick={() => answer('approved')}>Approve</button><button disabled={busy} onClick={() => answer('rejected')}>Reject</button></div>
        </>
      ) : review.answeredAt ? <span className="small muted">Answered by {review.answeredBy} on {when(review.answeredAt)}</span> : <span className="small muted">{review.state === 'expired' ? 'Nobody answered in time, so the automation went on without an answer.' : 'The run ended before anyone answered.'}</span>}
    </section>
  )
}

/** The review a message pointed at (`#/review/<id>`): its run, where it is answered. */
function LinkedReview({ id, admin }: { id: string; admin?: boolean }) {
  const r = useGet<{ runId: string; status: string }>(`/v1/reviews/${id}`)
  if (!r.data) return r.error ? <section className="card"><Empty title="This review was not found"><a href="#/review">Show what is waiting</a></Empty></section> : <Loading />
  if (r.data.status === 'cancelled') return <section className="card"><Empty title="This review is not waiting any more"><a href="#/review">Show what is waiting</a></Empty></section>
  return <ClientRun id={r.data.runId} admin={admin} />
}

function ClientReviews() {
  const q = useGet<any[]>('/v1/reviews', { every: 5000 })
  const [open, setOpen] = useState<string>()
  const guest = useContext(Guest)
  return (
    <>
      <PageHeader title="Waiting for you" description="Questions the automation could not settle alone." />
      {!q.data ? q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : <Loading /> : q.data.length === 0 ? <section className="card"><Empty title="Nothing is waiting">You are up to date.</Empty></section> : q.data.map((rv: any) => (
        <section key={rv.id} className="card">
          <h2>{rv.question}</h2>
          <button className="sm" onClick={() => setOpen(open === rv.id ? undefined : rv.id)}>{open === rv.id ? 'Hide the details' : 'Show the details'}</button>
          {open === rv.id && <Data value={rv.data} />}
          <a className="small" href={`#/runs/${rv.runId}`}>{guest ? 'Open the run' : 'Open the run to answer'}</a>
        </section>
      ))}
    </>
  )
}

function ClientCosts() {
  const c = useGet<any>('/v1/client/costs?days=30')
  if (!c.data) return c.error ? <ErrorBox error={c.error} onRetry={c.reload} /> : <Loading what="costs" />
  const max = Math.max(0.0001, ...c.data.daily.map((d: any) => d.costUsd))
  return (
    <>
      <PageHeader title="Costs" description={`The last ${c.data.days} days.`} />
      <div className="cards">
        <section className="card"><span className="muted small">Total</span><h2>{usd(c.data.totalUsd)}</h2></section>
        <section className="card"><span className="muted small">Today</span><h2>{usd(c.data.today.costUsd)}</h2><span className="small muted">{c.data.today.runs} runs{c.data.today.dailyLimitUsd ? `, daily limit ${usd(c.data.today.dailyLimitUsd)}` : ''}</span></section>
      </div>
      <section className="card">
        <h2>Per day</h2>
        <div className="bars" role="img" aria-label="Cost per day">{c.data.daily.map((d: any) => <span key={d.day} title={`${d.day}: ${usd(d.costUsd)}`} style={{ height: `${Math.max(4, (d.costUsd / max) * 100)}%` }} />)}</div>
      </section>
      <section className="card flush"><div className="list">{c.data.byWorkflow.map((w: any) => <div key={w.workflow} className="list-item"><b>{w.workflow}</b><span className="muted">{w.runs} runs, {usd(w.costUsd)}</span></div>)}</div></section>
    </>
  )
}
