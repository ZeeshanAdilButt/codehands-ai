/** The details beside the list of a run: the whole run, a box, an item of a for-each, a call or a wait. */
import { Fragment, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { GET, Hosted, useGet } from '../api'
import { KIND_LABEL, KindIcon, Notice, Spinner, Tabs } from '../ui'
import { ChangeList, Code, ErrorState, Skeleton, StatusPill, ago, diffJson, dur, exact, num, plural, short, usd } from '../operate-ui'
import { Icon } from '../icons'
import { Original } from '../Original'
import { Readable, Said } from '../Readable'
import { askAndWhy, originalOf } from '../review-fields'
import { gaveOf } from '../run-path'
import { answerName } from '../RunWith'
import type { Touch } from '../data-view'
import { Touches } from '../Touches'
import { arranged, inOrder, isEmpty, isObj, isWide, labelOf, parsedJson, promptParts, type BoxFields, type FieldOrder } from '../readable-value'
import type { GNode } from '../Canvas'
import { findSpan, nameOf, walk, type Span, type Trace } from '../waterfall'
import { KeepBoxCase } from './KeepBoxCase'
import { RunMail, type Mail } from './RunMail'
import { RunCalls, type Called } from './RunCalls'
import type { Recognised } from '../customer-view'

export interface ReviewRow { id: string; nodeId?: string; status: string; question: string | null; data: unknown; answer: any; answeredBy: string | null; askedAt: string | null; answeredAt: string | null; dueAt?: string | null; alsoWith?: string | null; need?: number; votes?: { by: string; decision: string; at: string }[] }
export interface RunSummary {
  run: { id: string; workflow: string; bundleId: string | null; status: string; mode: string; label: string; parentRunId: string | null; trigger: string | null; customer: string | null; customerName: string | null; recognised: Recognised | null; askedWorkflow: string | null; usedCustomerTexts: { key: string; version: number | null }[]; input: unknown; output: unknown; error: string | null; costUsd: number; tokens: number; steps: number; createdAt: string; startedAt: string | null; finishedAt: string | null; purged: boolean; answeredBy: string[] }
  reviews: ReviewRow[]
  replays: { id: string; status: string; mode: string; costUsd: number; createdAt: string }[]
  /** Emails it sent and the replies, the run whose email its own one answers, and whether the page may offer practice. */
  caller?: { id: string; workflow: string; status: string } | null; called?: Called[]
  messages?: Mail[]; replyToRunId?: string | null; waitingFor?: { kind: string; until: string | null; who?: string | null } | null; practice?: boolean
}
interface EventRow { seq: number; type: string; ts: string; data: Record<string, any> }
export interface Step {
  box: { nodeId: string; visit: number; attempt: number; status: string; input: unknown; output: unknown; error: string | null; port: string | null; startedAt: string | null; finishedAt: string | null; ms: number | null; model: string | null; tokensIn: number; tokensOut: number; cachedTokens: number; cacheWriteTokens: number; costUsd: number }
  events: EventRow[]; eventsTotal: number; reviews: ReviewRow[]; typedPrompt: boolean
  prompts: { id: string; key: string; version: number; text: string }[]
  customerTexts: { id: string; key: string; customer: string; customerName: string | null; version: number | null; mode: 'add' | 'replace'; text: string }[]
  memories: { id: string; text: string }[]
  /** Whose approval let this Action through a rule. */
  approvals?: { reviewId: string; by: string | null; at: string }[]
}
export interface Ctx {
  run: RunSummary; trace: Trace; meta: Record<string, GNode>; select: (s: Span) => void; every?: number
  label: (node: string) => string
  /** The id of a box, when its name says something else. */
  idOf: (node: string) => string | undefined
  boxes: BoxFields
  /** The box is set to be skipped when it fails (`on_fail: skip`). */
  skips: (node: string) => boolean
  /** Boxes that were already fetched, by address. */
  steps: Map<string, Step>
}

const EVENT_WORDS: Record<string, string> = {
  'node.started': 'Step started', 'node.finished': 'Step finished', 'node.failed': 'Step failed', 'node.retried': 'A try failed, the step tried again', 'node.retry_scheduled': 'A try failed, the next one is planned', 'call.model': 'Model call', 'call.tool': 'Tool call', 'call.connection': 'Database query', 'call.http': 'Web request',
  'review.asked': 'Asked a person', 'review.answered': 'A person answered', 'review.changed': 'A person changed the data', 'review.expired': 'Nobody answered in time', 'memory.used': 'Memories added to a prompt', 'budget.exceeded': 'Budget passed', 'policy.blocked': 'A rule blocked an action', 'policy.checked': 'A rule needed approval', 'wait.started': 'Started to wait', 'wait.ended': 'The wait was over', 'workflow.started': 'Started another workflow', 'runner.event': 'Progress from a local runner', 'replay.unanswered': 'The record had no answer',
}
export const stepUrl = (run: string, node: string, visit: number, after?: number) => `/v1/runs/${run}/steps/${encodeURIComponent(node)}?visit=${visit}${after ? `&after=${after}` : ''}`

/** Facts in one quiet line, instead of a table that pushes the data away. */
const Facts = ({ items }: { items: (ReactNode | false | null | undefined)[] }) => <p className="rp-facts">{items.filter(Boolean).map((x, i) => <span key={i}>{x}</span>)}</p>
/** The name of what is shown. That it went well needs no badge. */
function Head({ icon, title, id, status }: { icon?: ReactNode; title: ReactNode; id?: string; status?: string }) {
  return <header className="rp-head"><h2>{icon}<span className="op-wrap"><span title={id && `Its id is ${id}`}>{title}</span></span></h2>{status && !['ok', 'finished'].includes(status) && <StatusPill status={status} label={status === 'waiting' ? 'Waiting' : undefined} />}</header>
}
const statusOf = (s: Span) => s.state
const Why = ({ children }: { children: ReactNode }) => <p className="rp-why op-wrap">{children}</p>
/** A box that failed and did not stop the run: what that meant for the rest. */
const WentOn = ({ ctx, node, item }: { ctx: Ctx; node: string; item?: boolean }) => (ctx.skips(node) ? <p>The run went on: {ctx.label(node)} is set to be skipped when it fails. The steps after it got no result{item ? ' for this item' : ' from it'}.</p> : null)
/** Read a box, at once when it was read before. */
function useStep(ctx: Ctx, url: string | null, every?: number) {
  const st = useGet<Step>(url, { every })
  useEffect(() => { if (url && st.data) ctx.steps.set(url, st.data) }, [url, st.data, ctx.steps])
  return { ...st, data: st.data ?? (url ? ctx.steps.get(url) : undefined) }
}
/** Working time and waiting time are two numbers: a box that waited a day for a person was not slow. */
const times = (s: Span) => (s.waitMs > 0 ? <>worked {dur(s.workMs)}, waited {dur(s.waitMs)}</> : <>{dur(s.ms)}</>)

/** What a person was asked, what they decided and what they corrected. `onOpen` shows only that there are corrections. */
function Decision({ r, onOpen }: { r: ReviewRow; onOpen?: () => void }) {
  const a = isObj(r.answer) ? r.answer : undefined
  const data = isObj(r.data) ? r.data : {}
  // an answer may repeat a field it left as it was
  const changes = a && isObj(a.changes) ? Object.entries(inOrder(a.changes) as object).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(data[k])) : []
  const waited = r.askedAt && r.answeredAt ? new Date(r.answeredAt).getTime() - new Date(r.askedAt).getTime() : null
  const [ask, why] = askAndWhy(r.question || 'A person was asked')
  return (
    <section className="rp-decision" aria-label="A person's decision">
      <h3><Icon name="user" size={14} /> {ask}</h3>
      {why && <p className="op-wrap" style={{ margin: 0 }}><b style={{ color: 'var(--bad)' }}>Why it stopped:</b> {why}</p>}
      {r.status === 'asked' ? <p>{(r.need ?? 1) > 1 ? `${r.votes?.length ?? 0} of ${r.need} people said yes${r.votes?.length ? `: ${r.votes.map((v) => v.by).join(', ')}` : ''}.` : 'Nobody has answered yet.'} Asked {ago(r.askedAt)}{r.alsoWith && <>, now also with {r.alsoWith}</>}.{r.dueAt && <> The time is up {exact(r.dueAt)}.</>} <a href={`#/review/${r.id}`}>Answer it</a></p>
        : r.status === 'expired' ? <p>Nobody answered in time{r.dueAt && <span className="muted">, {exact(r.dueAt)}</span>}.</p>
        : r.status === 'cancelled' ? <p className="muted">Closed without an answer, because the run stopped.</p>
          : <p>{r.answeredBy ? <b className="op-wrap">{r.answeredBy}</b> : 'A person'} decided <b>{String(a?.decision ?? 'something')}</b>{waited !== null && <> after {dur(waited)}</>}{r.answeredAt && <span className="muted">, {exact(r.answeredAt)}</span>}.</p>}
      {a?.comment ? <blockquote className="op-wrap">{String(a.comment)}</blockquote> : null}
      {changes.length > 0 && (onOpen ? <p>{plural(changes.length, 'field')} corrected: {changes.map(([k]) => labelOf(k)).join(', ')}. <button type="button" className="linklike" onClick={onOpen}>See the corrections</button></p> : (
        <dl className="rp-fixes" aria-label="What the person corrected">
          {changes.map(([k, v]) => <div key={k}><dt title={k}>{labelOf(k)}</dt>{k in data && <dd data-k="was"><span className="small">Was</span><del><Readable plain value={data[k]} none="empty" /></del></dd>}<dd data-k="now"><span className="small">Corrected to</span><ins><Readable plain value={v} none="empty" /></ins></dd></div>)}
        </dl>
      ))}
    </section>
  )
}

function InOut({ ctx, input, output, inTitle = 'What it got', outTitle = 'What it gave', none, noInput, inOf, outOf }: { ctx: Ctx; input: unknown; output: unknown; inTitle?: string; outTitle?: string; none?: ReactNode; noInput?: ReactNode; inOf?: FieldOrder; outOf?: FieldOrder }) {
  const wide = useMemo(() => [input, output].some((v) => isWide(arranged(v, ctx.boxes))), [input, output, ctx.boxes])
  return <div className="rp-two" data-wide={wide || undefined}><Readable title={inTitle} value={input} none={noInput} order={inOf} /><Readable title={outTitle} value={output} none={none} order={outOf} /></div>
}

// ---- the whole run ----------------------------------------------------------------------------------------------

export function RunPane({ ctx, children }: { ctx: Ctx; children?: ReactNode }) {
  const { run: d, trace } = ctx
  const r = d.run
  const parent = useGet<RunSummary>(r.parentRunId ? `/v1/runs/${r.parentRunId}?view=summary` : null)
  const versus = useMemo(() => (parent.data ? diffJson(parent.data.run.output, r.output) : []), [parent.data, r.output])
  const live = ['queued', 'running'].includes(r.status)
  const stopped = trace.root.notes?.filter((n) => n.type === 'budget.exceeded')
  // a run's result holds the result of every step: `gaveOf` picks what to show of it
  const nodes = isObj(r.output) && isObj(r.output.nodes) ? r.output.nodes : undefined
  const gave = nodes ? gaveOf(trace.root, nodes) : []
  const decision = (x: ReviewRow) => {
    const at = x.nodeId ? findSpan(trace.root, (s) => s.kind === 'box' && s.node === x.nodeId)?.span : undefined
    return <Decision key={x.id} r={x} onOpen={at && (() => ctx.select(at))} />
  }
  const asks = d.reviews.find((x) => x.status === 'asked')
  const starts = trace.root.children.find((s) => ctx.meta[s.node ?? '']?.kind === 'trigger')?.node ?? Object.keys(ctx.meta).find((k) => ctx.meta[k]!.kind === 'trigger')
  // what failed without stopping the run is easy to miss behind a green "finished"
  const skipped = useMemo(() => { const out: { box: Span; item?: Span }[] = []; if (r.status !== 'failed') walk(trace.root, (s, parents) => { if (s.kind === 'box' && s.state === 'failed') out.push({ box: s, item: parents.find((p) => p.kind === 'item') }) }); return out }, [trace.root, r.status])
  return (
    <div className="rp">
      {r.purged && <p className="muted">The data of this run was deleted by the retention rule.</p>}
      {stopped?.map((n) => <Why key={n.seq}><b>Stopped at a limit.</b> {n.text}</Why>)}
      {d.reviews.filter((x) => x.status === 'asked').map(decision)}
      {skipped.length > 0 && <ul className="rp-skipped" aria-label="What failed on the way">{skipped.slice(0, 5).map(({ box, item }) => <li key={box.id}><Icon name="xCircle" size={14} /><span className="op-wrap"><button type="button" className="linklike" onClick={() => ctx.select(item ?? box)}>{item ? `${nameOf(item, ctx.label)} of ${ctx.label(item.name)}` : ctx.label(box.name)}</button> failed: {box.error ?? 'no reason was recorded'}{ctx.skips(box.name) && '. The run went on without it.'}</span></li>)}{skipped.length > 5 && <li className="muted">and {num(skipped.length - 5)} more</li>}</ul>}
      <RunCalls ctx={ctx} />
      <RunMail ctx={ctx} />
      <RunWrites ctx={ctx} />
      <div className="rv-panes">
        <div className="rv-pane rv-paper"><h3>{originalOf(r.input)?.from ? 'The email' : 'What came in'}</h3><Original value={r.input} order={starts ? ctx.boxes[starts]?.out : undefined} /></div>
        <div className="rv-pane rp-results">
          {asks ? <Readable title="The result so far" value={asks.data} order={asks.nodeId ? ctx.boxes[asks.nodeId]?.in : undefined} />
            : gave.length ? (
              <>
                {gave.slice(0, 12).map((x) => <Readable key={`${x.item}:${x.node}`} title={gave.length > 1 ? `${ctx.label(x.node)}${x.item === undefined ? '' : `, item ${x.item + 1}`}` : 'The result'} value={x.value} order={ctx.boxes[x.node]?.out} />)}
                {gave.length > 12 && <p className="small muted">12 of {num(gave.length)} results. Open a step above to see the others.</p>}
              </>
            )
              : <Readable title="The result" value={r.output} none={live ? 'The run is still going.' : r.status === 'waiting' ? 'None yet.' : r.status === 'finished' ? 'The run gave no result.' : 'The run stopped before it had a result.'} />}
        </div>
      </div>
      {d.reviews.filter((x) => x.status !== 'asked').map(decision)}
      {parent.data && (
        <section className="col">
          <h3>Compared with run <a href={`#/runs/${parent.data.run.id}`}>{short(parent.data.run.id)}</a></h3>
          <p className="muted">{labelOf(parent.data.run.status)} for {usd(parent.data.run.costUsd)} then, {r.status} for {usd(r.costUsd)} now.</p>
          <ChangeList changes={versus} before="Original" after="This run" empty="The same result." />
        </section>
      )}
      {children}
    </div>
  )
}

/** Where the run wrote, one line per step, so the way to its rows is on the first page. */
function RunWrites({ ctx }: { ctx: Ctx }) {
  const d = useGet<Touch[]>(`/v1/runs/${ctx.run.run.id}/data?after=${ctx.run.run.steps}-${ctx.run.run.status}`)
  const wrote = (d.data ?? []).filter((t) => t.op === 'write')
  const steps = [...new Map(wrote.map((t) => [`${t.step} ${t.visit}`, t])).values()].slice(0, 10)
  if (!steps.length) return null
  return <section className="col" aria-label="What this run wrote">{steps.map((t) => <Touches key={`${t.step} ${t.visit}`} all={wrote} step={t.step} visit={t.visit} />)}</section>
}
function StepTouches({ run, step, visit, done }: { run: string; step: string; visit: number; done: string }) {
  const d = useGet<Touch[]>(`/v1/runs/${run}/data?after=${encodeURIComponent(done)}`)
  return <Touches all={d.data} step={step} visit={visit} />
}

// ---- a box ------------------------------------------------------------------------------------------------------

type BoxTab = 'data' | 'changed' | 'model' | 'calls' | 'log'

/** One visit of a box, or one try of it. `span` is missing when the page's trace does not hold it (a very long run). */
export function BoxPane({ ctx, node, visit, span, attempt, initialTab, onTab }: { ctx: Ctx; node: string; visit: number; span?: Span; attempt?: number; initialTab: string; onTab: (t: string | undefined) => void }) {
  const hosted = useContext(Hosted)
  const run = ctx.run.run
  const open = !!span && span.end === null
  // every step of the run is on the page and this one is not among them: there is nothing to ask for
  const never = !span && ctx.trace.shown >= ctx.trace.totals.spans
  const st = useStep(ctx, never ? null : stepUrl(run.id, node, visit), open ? ctx.every : undefined)
  const more = useEvents(run.id, node, visit, st.data)
  const caseBoxes = useGet<{ client: string | null; boxes: string[] }>(hosted ? null : `/api/runs/${run.id}/case-boxes`)
  const [tab, setTab] = useState<BoxTab>((['data', 'changed', 'model', 'calls', 'log'] as BoxTab[]).find((t) => t === initialTab) ?? 'data')
  const b = st.data?.box
  const changes = useMemo(() => (b ? diffJson(b.input, b.output) : []), [b])
  const meta = ctx.meta[node]
  const title = <>{ctx.label(node)}{visit > 1 ? <span className="muted"> visit {visit}</span> : null}{attempt ? <span className="muted"> try {attempt}</span> : null}</>
  if (never || (st.error && !st.data)) return <div className="rp"><Head title={title} id={ctx.idOf(node)} />{never || st.status === 404 ? <p className="muted">This step did not run in this run.</p> : <ErrorState what="this step" error={st.error!} retry={st.reload} />}</div>
  if (!st.data || !b) return <div className="rp"><Head icon={meta && <KindIcon kind={meta.kind} />} title={title} id={ctx.idOf(node)} status={span && statusOf(span)} /><Skeleton rows={6} label="Loading the step" /></div>
  const attempts = Math.max(b.attempt, span?.attempt ?? 1)
  const asked = st.data.reviews.find((r) => r.status === 'asked')
  const events = attempt ? more.events.filter((e) => (e.data.attempt ?? attempt) === attempt) : more.events
  const calls = events.filter((e) => e.type.startsWith('call.'))
  const models = calls.filter((e) => e.type === 'call.model')
  const ended = !['queued', 'running'].includes(run.status)
  const next = b.status === 'retrying' ? more.events.filter((e) => e.type === 'node.retry_scheduled').at(-1) : undefined
  const failedTries = more.events.filter((e) => (e.type === 'node.retried' || e.type === 'node.retry_scheduled') && (!attempt || e.data.attempt === attempt)).map((e) => ({ n: e.data.attempt as number | undefined, error: String(e.data.error ?? 'No reason was recorded.') }))
  // the reason is said once: the tries that failed in the same way are only counted
  const reason = attempt && attempt !== attempts ? failedTries[0]?.error : b.status !== 'ok' ? b.error ?? undefined : undefined
  const others = [...new Map(failedTries.filter((t) => t.error !== reason).map((t) => [t.error, failedTries.filter((x) => x.error === t.error)]))]
  const tabs: [BoxTab, string][] = [['data', 'Data'], ['changed', 'Changes']]
  if (models.length || st.data.prompts.length || st.data.customerTexts.length) tabs.push(['model', 'Model'])
  if (calls.length) tabs.push(['calls', `Calls (${calls.length}${more.left ? '+' : ''})`])
  tabs.push(['log', 'Log'])
  const at = tabs.some((t) => t[0] === tab) ? tab : 'data'
  return (
    <div className="rp">
      <Head icon={meta && <KindIcon kind={meta.kind} />} title={title} id={ctx.idOf(node)} status={span ? statusOf(span) : b.status === 'retrying' ? 'waiting' : b.status} />
      <Facts items={[
        meta && <span title={meta.use}>{KIND_LABEL[meta.kind] ?? meta.kind}</span>, <span title={b.startedAt ? `Started ${exact(b.startedAt)}` : undefined}>{span ? times(span) : dur(b.ms)}</span>, b.model && answerName(b.model),
        (b.tokensIn > 0 || b.tokensOut > 0) && <span title={`${num(b.cachedTokens)} read from the cache, ${num(b.cacheWriteTokens)} written to it`}>{num(b.tokensIn)} tokens in{b.cachedTokens > 0 ? ` (${num(b.cachedTokens)} cached)` : ''}, {num(b.tokensOut)} out</span>,
        b.costUsd > 0 && usd(b.costUsd), b.port && b.port !== 'default' && <>went to {b.port}</>, !attempt && attempts > 1 && <>{attempts} tries{reason && !others.length ? ', same error' : ''}</>,
      ]} />
      {reason && <Why>{reason}</Why>}
      {b.status === 'failed' && !attempt && <WentOn ctx={ctx} node={node} />}
      {next && <Notice tone="warn">Tries again {exact(next.data.at)}, until {exact(next.data.until)}.</Notice>}
      {others.length > 0 && <ul className="rp-tries" aria-label="Tries that failed">{others.map(([error, all]) => <li key={error} className="op-wrap">{all.length > 1 ? `${all.length} tries` : `Try ${all[0]!.n ?? ''}`} failed: {error}</li>)}</ul>}
      {st.data.reviews.map((r) => <Decision key={r.id} r={r} />)}
      {st.data.approvals?.map((a) => <p key={a.reviewId} className="small">Approved by <a href={`#/review/${a.reviewId}`}>{a.by ?? 'a person'}</a>, {exact(a.at)}</p>)}
      <Tabs label="Details of this step" value={at} onChange={(t) => { setTab(t); onTab(t === 'data' ? undefined : t) }} tabs={tabs} />
      {at === 'data' && <>
        {run.purged && <p className="small muted">The data was deleted by the retention rule.</p>}
        <StepTouches run={run.id} step={node} visit={visit} done={b.finishedAt ?? b.status} />
        <InOut ctx={ctx} input={b.input ?? asked?.data} inOf={ctx.boxes[node]?.in} noInput={b.status === 'running' ? 'Recorded when the step is done.' : undefined} output={b.output} outOf={ctx.boxes[node]?.out} none={b.status === 'failed' ? 'None, the step failed.' : b.status === 'ok' ? 'None.' : 'None yet.'} />
        {b.status === 'ok' && caseBoxes.data?.boxes.includes(node) && <KeepBoxCase runId={run.id} n={{ nodeId: node, visit }} />}
      </>}
      {at === 'changed' && <ChangeList changes={changes} before="Input" after="Output" removed="not passed on" empty={b.status === 'failed' ? 'The step failed, so there is nothing to compare.' : 'The step changed nothing.'} />}
      {at === 'model' && <Conversation step={st.data} calls={models} order={ctx.boxes[node]?.out} />}
      {at === 'calls' && <CallList ctx={ctx} calls={calls} />}
      {at === 'log' && <Log events={events} start={run.startedAt ?? run.createdAt} />}
      {['model', 'calls', 'log'].includes(at) && more.left > 0 && <button type="button" className="sm" disabled={more.busy} onClick={more.load}>{more.busy ? <><Spinner /> Loading</> : `Load the next ${Math.min(more.left, 100)} of ${num(more.left)} events`}</button>}
    </div>
  )
}

/** The events of a visit: the first hundred come with the box, the next ones when they are asked for. */
function useEvents(run: string, node: string, visit: number, first?: Step) {
  const [next, setNext] = useState<EventRow[]>([])
  const [busy, setBusy] = useState(false)
  const events = useMemo(() => { const last = first?.events.at(-1)?.seq ?? 0; return [...(first?.events ?? []), ...next.filter((e) => e.seq > last)] }, [first, next])
  const load = () => {
    setBusy(true)
    GET<Step>(stepUrl(run, node, visit, events.at(-1)?.seq)).then((r) => setNext([...next, ...r.events]), () => undefined).finally(() => setBusy(false))
  }
  return { events, left: Math.max(0, (first?.eventsTotal ?? 0) - events.length), load, busy }
}

const textName = (t: Step['customerTexts'][number]) => `Text for ${t.customerName ?? t.customer}${t.version === null ? '' : `, version ${t.version}`}${t.mode === 'replace' ? ', used instead of the prompt' : ''}`
const sentParts = (prompt: string, step?: Step) => promptParts(prompt, { customer: !!step?.customerTexts.some((t) => t.mode === 'add'), memory: !!step?.memories.length })
/** What the model was told and what it said, in order, and what the prompt was made of. */
function Conversation({ step, calls, order }: { step: Step; calls: EventRow[]; order?: FieldOrder }) {
  // what was added to a prompt shows in its place in the conversation; here is only what cannot be seen there
  const inPlace = new Set(calls.flatMap((c) => (typeof c.data.input?.prompt === 'string' ? sentParts(c.data.input.prompt, step).map((p) => p.kind) : [])))
  const parts = [
    ...step.prompts.map((p) => ({ id: p.id, name: `Prompt template ${p.key}, version ${p.version}`, text: p.text })),
    ...step.customerTexts.filter((t) => t.mode === 'replace' || !inPlace.has('customer')).map((t) => ({ id: t.id, name: `${textName(t)} (${t.key})`, text: t.text })),
    ...(inPlace.has('memory') ? [] : step.memories.map((m) => ({ id: m.id, name: 'Memory', text: m.text }))),
  ]
  return (
    <div className="rp-talks">
      {calls.length === 0 && <p className="muted">No model call is recorded for this step.</p>}
      {calls.map((c, i) => <Talk key={c.seq} call={c} step={step} order={order} title={calls.length > 1 ? `Call ${i + 1} of ${calls.length}` : undefined} />)}
      {(parts.length > 0 || step.typedPrompt) && (
        <ul className="rp-parts">{step.typedPrompt && <li>The prompt was typed for this rerun.</li>}{parts.map((p) => <li key={p.id}><details><summary>{p.name}</summary><pre className="rd-json" tabIndex={0}>{p.text}</pre></details></li>)}</ul>
      )}
    </div>
  )
}

function Talk({ call: c, title, step, order }: { call: EventRow; title?: string; step?: Step; order?: FieldOrder }) {
  const { input, output, error } = c.data
  const answer = typeof output?.text === 'string' ? output.text : output?.object ?? output?.output ?? output
  return (
    <article className="rp-talk" aria-label={title ?? 'Conversation with the model'}>
      {title && <h3>{title}</h3>}
      {input?.system && <Said who="System" text={input.system} />}
      {typeof input?.prompt === 'string' ? sentParts(input.prompt, step).map((p) => <Fragment key={p.kind}><Said who={p.kind === 'customer' ? step!.customerTexts.filter((t) => t.mode === 'add').map(textName).join(', ') : p.kind === 'memory' ? 'Memories' : 'Prompt'} text={p.text} /></Fragment>) : input && <Said who="Sent" text={input} />}
      {error ? <Why>{String(error)}</Why> : answer === null || answer === undefined ? <p className="muted">The answer was not recorded.</p> : <Said who={`Answer from ${answerName(String(output?.model ?? input?.model ?? c.data.name ?? 'the model'))}`} text={answer} order={order} />}
      <CallFacts c={c} />
      {input?.schema && <details><summary className="muted">Answer format</summary><Code value={input.schema} label="JSON schema" max={240} /></details>}
    </article>
  )
}

const CallFacts = ({ c }: { c: EventRow }) => (
  <>
    <Facts items={[c.data.replayed ? <>answered from the record (it took {dur(c.data.ms)} then)</> : dur(c.data.ms), (c.data.tokensIn > 0 || c.data.tokensOut > 0) && `${num(c.data.tokensIn)} tokens in, ${num(c.data.tokensOut)} out`, c.data.costUsd > 0 && usd(c.data.costUsd), c.data.attempt > 1 && `try ${c.data.attempt}`, c.data.noop && 'not really sent: a stand-in answered']} />
    {/* the gateway waited out a busy provider, or fell back to another model: say so, it explains the time */}
    {(c.data.output?.providerRetries ?? []).map((r: string, i: number) => <p key={i} className="small op-wrap">Provider busy, waited and tried again: {r}</p>)}
    {c.data.output?.fallbackReason && <p className="small op-wrap">Fell back from {answerName(String(c.data.output.requestedModel))} to {answerName(String(c.data.output.model))}: {c.data.output.fallbackReason}</p>}
  </>
)

/** Any other call: what was sent and what came back. */
function CallBody({ ctx, c, step, order }: { ctx: Ctx; c: EventRow; step?: Step; order?: FieldOrder }) {
  if (c.type === 'call.model') return <Talk call={c} step={step} order={order} />
  const { input, output, error } = c.data
  return <><CallFacts c={c} />{error && <Why>{String(error)}</Why>}<InOut ctx={ctx} input={input} output={typeof output === 'string' ? parsedJson(output) ?? output : output} inTitle="Sent" outTitle="Received" none={error ? 'None, the call failed.' : 'Nothing.'} /></>
}
const CallList = ({ ctx, calls }: { ctx: Ctx; calls: EventRow[] }) => (
  <ul className="rp-calls" aria-label="Outside calls of this step">
    {calls.map((c) => (
      <li key={c.seq}><details><summary><b>{EVENT_WORDS[c.type] ?? c.type}</b> <span className="op-wrap">{String(c.data.name ?? '')}</span><span className="muted op-num">{c.data.error ? 'failed · ' : ''}{dur(c.data.replayed ? 0 : c.data.ms)}{c.data.costUsd ? ` · ${usd(c.data.costUsd)}` : ''}</span></summary><div className="col"><CallBody ctx={ctx} c={c} /></div></details></li>
    ))}
  </ul>
)
const Log = ({ events, start }: { events: EventRow[]; start: string }) => (
  <>
    {events.length === 0 ? <p className="muted small">Nothing was recorded.</p> : (
      <ol className="op-events rp-log">
        {events.map((e) => (
          <li key={e.seq} data-bad={/failed|exceeded|blocked/.test(e.type)}>
            <span className="op-num muted small">+{dur(Math.max(0, new Date(e.ts).getTime() - new Date(start).getTime()))}</span>
            <details><summary><b>{EVENT_WORDS[e.type] ?? e.type}</b>{e.data.error ? <span className="op-wrap">: {String(e.data.error)}</span> : null}{e.type === 'runner.event' && e.data.text ? <span className="op-wrap">: {String(e.data.text)}</span> : null}</summary><Code value={e.data} label={e.type} max={240} /></details>
          </li>
        ))}
      </ol>
    )}
  </>
)

// ---- one call -----------------------------------------------------------------------------------------------------

export function CallPane({ ctx, span }: { ctx: Ctx; span: Span }) {
  const one = useGet<Step>(stepUrl(ctx.run.run.id, span.node!, span.visit!, Math.max(1, span.seq! - 1)))
  const c = one.data?.events.find((e) => e.seq === span.seq)
  const box = <button type="button" className="linklike" onClick={() => ctx.select({ ...span, id: `box:${span.node}:${span.visit}`, kind: 'box' })}>{ctx.label(span.node!)}</button>
  return (
    <div className="rp">
      <Head title={nameOf(span, ctx.label)} status={statusOf(span)} />
      <Facts items={[EVENT_WORDS[`call.${span.kind === 'database' ? 'connection' : span.kind}`], <>by {box}</>, exact(span.start)]} />
      {one.error && !one.data ? <ErrorState what="this call" error={one.error} retry={one.reload} /> : !one.data ? <Skeleton rows={5} label="Loading the call" /> : c ? <CallBody ctx={ctx} c={c} step={one.data} order={ctx.boxes[span.node!]?.out} /> : <p className="muted">{ctx.run.run.purged ? 'The data of this call was deleted by the retention rule.' : 'This call is not in the record.'}</p>}
    </div>
  )
}

// ---- a for-each and its items ---------------------------------------------------------------------------------------

export function LoopPane({ ctx, span }: { ctx: Ctx; span: Span }) {
  const total = span.count ?? span.children.length + (span.hidden ?? 0)
  const bad = span.children.filter((c) => c.state === 'failed')
  const skipping = [...new Set(bad.flatMap((c) => c.children.filter((b) => b.state === 'failed' && ctx.skips(b.name)).map((b) => b.name)))]
  return (
    <div className="rp">
      <Head icon={<KindIcon kind="for-each" />} title={ctx.label(span.name)} id={ctx.idOf(span.name)} status={statusOf(span)} />
      <Facts items={[plural(total, 'item'), bad.length > 0 && `${num(bad.length)} failed`, times(span), span.costUsd > 0 && usd(span.costUsd)]} />
      {span.error && <Why>{span.error}</Why>}
      {bad.length > 0 && skipping.length > 0 && <p>The run went on: {skipping.map(ctx.label).join(' and ')} {skipping.length > 1 ? 'are' : 'is'} set to be skipped when {skipping.length > 1 ? 'they fail' : 'it fails'}.</p>}
      {total === 0 ? <p className="muted">The list was empty, so nothing ran.</p> : (
        <ul className="rp-items" aria-label="Items">
          {span.children.slice(0, 200).map((c) => (
            <li key={c.id}><button type="button" data-state={c.state} onClick={() => ctx.select(c)}><span>Item {(c.item ?? 0) + 1}</span><span className="op-wrap">{c.state === 'failed' ? c.error ?? c.children.find((b) => b.state === 'failed')?.error ?? 'Failed' : c.state === 'ok' ? 'Done' : c.state === 'waiting' ? 'Waiting' : c.state === 'running' ? 'Working' : 'Cancelled'}</span><span className="op-num muted">{dur(c.ms)}{c.costUsd ? ` · ${usd(c.costUsd)}` : ''}</span></button></li>
          ))}
        </ul>
      )}
      {total > Math.min(200, span.children.length) && <p className="muted">{num(Math.min(200, span.children.length))} of {num(total)} items. The list of steps loads the others.</p>}
    </div>
  )
}

export function ItemPane({ ctx, span, loop }: { ctx: Ctx; span: Span; loop?: Span }) {
  const boxes = span.children.filter((c) => c.kind === 'box')
  const first = boxes[0]
  const last = boxes.at(-1)
  const url = (b?: Span) => (b ? stepUrl(ctx.run.run.id, b.node!, b.visit!) : null)
  const a = useStep(ctx, url(first))
  const z = useStep(ctx, url(last), last && last.end === null ? ctx.every : undefined)
  const broke = boxes.find((b) => b.state === 'failed')
  const total = loop?.count
  return (
    <div className="rp">
      <Head icon={<Icon name="list" />} title={<>{nameOf(span, ctx.label)}{total ? <span className="muted"> of {num(total)}</span> : null}</>} status={statusOf(span)} />
      <Facts items={[`in ${ctx.label(span.name)}`, times(span), span.costUsd > 0 && usd(span.costUsd)]} />
      {broke ? <><Why>{boxes.length > 1 && <b>{ctx.label(broke.name)}: </b>}{broke.error ?? span.error ?? 'No reason was recorded.'}</Why><WentOn ctx={ctx} node={broke.name} item /></> : span.error && <Why>{span.error}</Why>}
      {boxes.length > 1 && <ol className="rp-path" aria-label="Steps this item went through">{boxes.map((b) => <li key={b.id}><button type="button" className="sm" onClick={() => ctx.select(b)}>{b.state === 'failed' && <Icon name="xCircle" size={14} />}{ctx.label(b.name)}{b.exit ? <span className="muted">: {b.exit}</span> : null}</button></li>)}</ol>}
      {(a.error && !a.data) || (z.error && !z.data) ? <ErrorState what="this item" error={(a.error ?? z.error)!} retry={() => { a.reload(); z.reload() }} /> : !a.data || !z.data ? <Skeleton rows={5} label="Loading the item" />
        : <InOut ctx={ctx} input={a.data.box.input} inOf={ctx.boxes[first!.node!]?.in} output={z.data.box.output} outOf={ctx.boxes[last!.node!]?.out} none={span.state === 'failed' ? 'None, the item failed.' : 'None.'} />}
    </div>
  )
}

/** A wait that no box did anything in. */
export function PausePane({ ctx, span }: { ctx: Ctx; span: Span }) {
  const f = span.waitFor
  const words = f ? (span.end === null ? (f.until ? `Goes on by itself on ${exact(f.until)}.` : 'It goes on when that is over.') : f.expired && f.kind !== 'time' ? 'Nothing came in time.' : '') : span.kind === 'pause' ? `A try of ${ctx.label(span.name)} failed, and the step is set to try again later.` : 'No worker was free yet. When this is long or often, more workers help.'
  return <div className="rp"><Head icon={<Icon name="clock" />} title={nameOf(span, ctx.label)} status={span.end === null ? 'waiting' : undefined} /><Facts items={[dur(span.ms), <span className="muted">from {exact(span.start)}{span.end ? ` to ${exact(span.end)}` : ''}</span>]} />{words && <p>{words}</p>}{f?.kind === 'child' && <RunCalls ctx={ctx} at={span} />}{(f?.kind === 'message' || span.end === null) && <RunMail ctx={ctx} />}</div>
}
