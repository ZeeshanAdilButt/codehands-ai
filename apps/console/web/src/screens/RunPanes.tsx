/** The details beside the list of a run: the whole run, a box, an item of a for-each, a call or a wait. */
import { Fragment, useContext, useMemo, useState, type ReactNode } from 'react'
import { GET, Hosted, useGet } from '../api'
import { KIND_LABEL, KindIcon, Notice, Tabs } from '../ui'
import { ChangeList, Code, ErrorState, Skeleton, StatusPill, Tag, ago, diffJson, dur, exact, num, plural, short, usd } from '../operate-ui'
import { Icon } from '../icons'
import { Readable } from '../Readable'
import { isEmpty, isObj, labelOf, parsedJson, promptParts } from '../readable-value'
import type { GNode } from '../Canvas'
import { findSpan, nameOf, type Span, type Trace } from '../waterfall'
import { KeepBoxCase, RerunBox } from './RunRerun'
import { RunMail, type Mail } from './RunMail'
import { RunCalls, type Called } from './RunCalls'
import type { Recognised } from '../customer-view'

export interface ReviewRow { id: string; nodeId?: string; status: string; question: string | null; data: unknown; answer: any; answeredBy: string | null; askedAt: string | null; answeredAt: string | null; dueAt?: string | null; alsoWith?: string | null; need?: number; votes?: { by: string; decision: string; at: string }[] }
export interface RunSummary {
  run: { id: string; workflow: string; bundleId: string | null; status: string; mode: string; label: string; parentRunId: string | null; trigger: string | null; customer: string | null; customerName: string | null; recognised: Recognised | null; askedWorkflow: string | null; usedCustomerTexts: { key: string; version: number | null }[]; input: unknown; output: unknown; error: string | null; costUsd: number; tokens: number; steps: number; createdAt: string; startedAt: string | null; finishedAt: string | null; purged: boolean }
  reviews: ReviewRow[]
  replays: { id: string; status: string; mode: string; costUsd: number; createdAt: string }[]
  /** Emails it sent and the replies, the run whose email its own one answers, and whether the page may offer practice. */
  caller?: { id: string; workflow: string; status: string } | null; called?: Called[]
  messages?: Mail[]; replyToRunId?: string | null; waitingFor?: { kind: string; until: string | null; who?: string | null } | null; practice?: boolean
}
interface EventRow { seq: number; type: string; ts: string; data: Record<string, any> }
interface Step {
  box: { nodeId: string; visit: number; attempt: number; status: string; input: unknown; output: unknown; error: string | null; port: string | null; startedAt: string | null; finishedAt: string | null; ms: number | null; model: string | null; tokensIn: number; tokensOut: number; cachedTokens: number; cacheWriteTokens: number; costUsd: number }
  events: EventRow[]; eventsTotal: number; reviews: ReviewRow[]; typedPrompt: boolean
  prompts: { id: string; key: string; version: number; text: string }[]
  customerTexts: { id: string; key: string; customer: string; customerName: string | null; version: number | null; mode: 'add' | 'replace'; text: string }[]
  memories: { id: string; text: string }[]
  /** Whose approval let this Action through a rule. */
  approvals?: { reviewId: string; by: string | null; at: string }[]
}
export interface Ctx { run: RunSummary; trace: Trace; meta: Record<string, GNode>; label: (node: string) => string; select: (s: Span) => void; every?: number }

const EVENT_WORDS: Record<string, string> = {
  'node.started': 'Box started', 'node.finished': 'Box finished', 'node.failed': 'Box failed', 'node.retried': 'A try failed, the box tried again', 'node.retry_scheduled': 'A try failed, the next one is planned', 'call.model': 'Model call', 'call.tool': 'Tool call', 'call.connection': 'Database query', 'call.http': 'Web request',
  'review.asked': 'Asked a person', 'review.answered': 'A person answered', 'review.changed': 'A person changed the data', 'review.expired': 'Nobody answered in time', 'memory.used': 'Memories added to a prompt', 'budget.exceeded': 'Budget passed', 'policy.blocked': 'A rule blocked an action', 'policy.checked': 'A rule needed approval', 'wait.started': 'Started to wait', 'wait.ended': 'The wait was over', 'workflow.started': 'Started another workflow', 'runner.event': 'Progress from a local runner', 'replay.unanswered': 'The record had no answer',
}
const stepUrl = (run: string, node: string, visit: number, after?: number) => `/v1/runs/${run}/steps/${encodeURIComponent(node)}?visit=${visit}${after ? `&after=${after}` : ''}`

/** Facts in one quiet line, instead of a table that pushes the data away. */
const Facts = ({ items }: { items: (ReactNode | false | null | undefined)[] }) => <p className="rp-facts">{items.filter(Boolean).map((x, i) => <span key={i}>{x}</span>)}</p>
function Head({ icon, title, status, tags, children }: { icon?: ReactNode; title: ReactNode; status?: string; tags?: ReactNode; children?: ReactNode }) {
  return <header className="rp-head"><h2>{icon}<span className="op-wrap">{title}</span></h2><span className="row">{status && <StatusPill status={status} label={status === 'waiting' ? 'Waiting' : undefined} />}{tags}</span>{children}</header>
}
const statusOf = (s: Span) => s.state
const Why = ({ children }: { children: ReactNode }) => <div className="notice bad op-wrap" role="alert">{children}</div>
/** Working time and waiting time are two numbers: a box that waited a day for a person was not slow. */
const times = (s: Span) => (s.waitMs > 0 ? <>worked {dur(s.workMs)}, waited {dur(s.waitMs)}</> : <>{dur(s.ms)}</>)

/** What a person was asked, what they decided and what they corrected. `onOpen` shows only that there are corrections. */
function Decision({ r, onOpen }: { r: ReviewRow; onOpen?: () => void }) {
  const a = isObj(r.answer) ? r.answer : undefined
  const data = isObj(r.data) ? r.data : {}
  // an answer may repeat a field it left as it was
  const changes = a && isObj(a.changes) ? Object.entries(a.changes).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(data[k])) : []
  const waited = r.askedAt && r.answeredAt ? new Date(r.answeredAt).getTime() - new Date(r.askedAt).getTime() : null
  return (
    <section className="rp-decision" aria-label="A person's decision">
      <p><Icon name="user" size={14} /> <b>{r.question || 'A person was asked.'}</b></p>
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

const InOut = ({ input, output, inTitle = 'What came in', outTitle = 'What came out', none, noInput }: { input: unknown; output: unknown; inTitle?: string; outTitle?: string; none?: ReactNode; noInput?: ReactNode }) => (
  <div className="rp-two"><Readable title={inTitle} value={input} none={noInput} /><Readable title={outTitle} value={output} none={none} /></div>
)

// ---- the whole run ----------------------------------------------------------------------------------------------

export function RunPane({ ctx, children }: { ctx: Ctx; children?: ReactNode }) {
  const { run: d, trace } = ctx
  const r = d.run
  const parent = useGet<RunSummary>(r.parentRunId ? `/v1/runs/${r.parentRunId}?view=summary` : null)
  const versus = useMemo(() => (parent.data ? diffJson(parent.data.run.output, r.output) : []), [parent.data, r.output])
  const live = ['queued', 'running'].includes(r.status)
  const stopped = trace.root.notes?.filter((n) => n.type === 'budget.exceeded')
  // a run's result holds the result of every box. What came out of the run is what its last box gave; the others are below.
  const nodes = isObj(r.output) && isObj(r.output.nodes) ? r.output.nodes : undefined
  const last = nodes && [...trace.root.children].reverse().find((s) => s.node && s.state === 'ok' && !isEmpty(nodes[s.node]))
  const output = last ? nodes[last.node!] : r.output
  const decision = (x: ReviewRow) => {
    const at = x.nodeId ? findSpan(trace.root, (s) => s.kind === 'box' && s.node === x.nodeId)?.span : undefined
    return <Decision key={x.id} r={x} onOpen={at && (() => ctx.select(at))} />
  }
  const boxes = nodes ? Object.entries(nodes).filter(([k, v]) => k !== last?.node && !isEmpty(v)) : []
  return (
    <div className="rp">
      <Head title="The whole run" status={r.status} />
      {r.purged && <Notice>The data of this run was deleted by the retention rule. When it ran, what it cost and how it ended are kept.</Notice>}
      {stopped?.map((n) => <Why key={n.seq}><b>Stopped at a limit.</b> {n.text}</Why>)}
      {d.reviews.filter((x) => x.status === 'asked').map(decision)}
      <RunCalls ctx={ctx} />
      <RunMail ctx={ctx} />
      <InOut input={r.input} output={output} none={live ? 'The run is still going. Its result shows here when it ends.' : r.status === 'waiting' ? 'There is no result yet: the run is waiting.' : r.status === 'finished' ? 'The run finished with no result.' : 'The run stopped before it had a result.'} />
      {last && <p className="small muted">The result is what the last box, <button type="button" className="linklike" onClick={() => ctx.select(last)}>{ctx.label(last.node!)}</button>, gave.</p>}
      {boxes.length > 0 && last && <details><summary>Results of the other boxes ({boxes.length})</summary><div className="col rp-boxes">{boxes.map(([k, v]) => <Readable key={k} title={ctx.label(k)} value={v} />)}</div></details>}
      {d.reviews.filter((x) => x.status !== 'asked').map(decision)}
      {parent.data && (
        <section className="col">
          <h3>Compared with the original run</h3>
          <p className="small muted">Run <a href={`#/runs/${parent.data.run.id}`}>{short(parent.data.run.id)}</a> ended {parent.data.run.status} and cost {usd(parent.data.run.costUsd)}. This run ended {r.status} and cost {usd(r.costUsd)}.</p>
          <ChangeList changes={versus} before="Original" after="This run" empty="The result is the same as the original run's." />
        </section>
      )}
      {children}
    </div>
  )
}

// ---- a box ------------------------------------------------------------------------------------------------------

type BoxTab = 'data' | 'changed' | 'model' | 'calls' | 'log' | 'rerun'

/** One visit of a box, or one try of it. `span` is missing when the page's trace does not hold it (a very long run). */
export function BoxPane({ ctx, node, visit, span, attempt, initialTab, onTab }: { ctx: Ctx; node: string; visit: number; span?: Span; attempt?: number; initialTab: string; onTab: (t: string | undefined) => void }) {
  const hosted = useContext(Hosted)
  const run = ctx.run.run
  const open = !!span && span.end === null
  const st = useGet<Step>(stepUrl(run.id, node, visit), { every: open ? ctx.every : undefined })
  const more = useEvents(run.id, node, visit, st.data)
  const caseBoxes = useGet<{ client: string | null; boxes: string[] }>(hosted ? null : `/api/runs/${run.id}/case-boxes`)
  const [tab, setTab] = useState<BoxTab>((['data', 'changed', 'model', 'calls', 'log', 'rerun'] as BoxTab[]).find((t) => t === initialTab) ?? 'data')
  const b = st.data?.box
  const changes = useMemo(() => (b ? diffJson(b.input, b.output) : []), [b])
  const meta = ctx.meta[node]
  const title = <>{meta?.label ?? node}{visit > 1 ? <span className="muted"> visit {visit}</span> : null}{attempt ? <span className="muted"> try {attempt}</span> : null}</>
  if (st.error && !st.data) return <div className="rp"><Head title={title} />{st.status === 404 ? <p className="muted">This box did not run in this run.</p> : <ErrorState what="this box" error={st.error} retry={st.reload} />}</div>
  if (!st.data || !b) return <div className="rp"><Head title={title} status={span && statusOf(span)} /><Skeleton rows={6} label="Loading the box" /></div>
  const attempts = Math.max(b.attempt, span?.attempt ?? 1)
  const asked = st.data.reviews.find((r) => r.status === 'asked')
  const events = attempt ? more.events.filter((e) => (e.data.attempt ?? attempt) === attempt) : more.events
  const calls = events.filter((e) => e.type.startsWith('call.'))
  const models = calls.filter((e) => e.type === 'call.model')
  const ended = !['queued', 'running'].includes(run.status)
  const next = b.status === 'retrying' ? more.events.filter((e) => e.type === 'node.retry_scheduled').at(-1) : undefined
  const failedTries = more.events.filter((e) => (e.type === 'node.retried' || e.type === 'node.retry_scheduled') && (!attempt || e.data.attempt === attempt))
  const tabs: [BoxTab, string][] = [['data', 'Input and output'], ['changed', 'What changed']]
  if (models.length || st.data.prompts.length || st.data.customerTexts.length) tabs.push(['model', 'Model'])
  if (calls.length) tabs.push(['calls', `Calls (${calls.length}${more.left ? '+' : ''})`])
  tabs.push(['log', 'Record'])
  if (!hosted && ended) tabs.push(['rerun', 'Rerun from here'])
  const at = tabs.some((t) => t[0] === tab) ? tab : 'data'
  return (
    <div className="rp">
      <Head icon={meta && <KindIcon kind={meta.kind} />} title={title} status={span ? statusOf(span) : b.status === 'retrying' ? 'waiting' : b.status}
        tags={<>{b.port && b.port !== 'default' && <Tag title="The exit the run left this box through">exit: {b.port}</Tag>}{!attempt && attempts > 1 && <Tag tone="w">{attempts} tries</Tag>}</>} />
      <Facts items={[
        meta && <span title={meta.use}>{KIND_LABEL[meta.kind] ?? meta.kind}</span>, span ? times(span) : dur(b.ms), b.model,
        (b.tokensIn > 0 || b.tokensOut > 0) && <span title={`${num(b.cachedTokens)} read from the cache, ${num(b.cacheWriteTokens)} written to it`}>{num(b.tokensIn)} tokens in{b.cachedTokens > 0 ? ` (${num(b.cachedTokens)} cached)` : ''}, {num(b.tokensOut)} out</span>,
        b.costUsd > 0 && usd(b.costUsd), b.startedAt && <span className="muted">started {exact(b.startedAt)}</span>,
      ]} />
      {b.error && b.status !== 'ok' && (!attempt || attempt === attempts) && <Why>{b.error}</Why>}
      {next && <Notice tone="warn">Tries again {exact(next.data.at)}, and keeps trying until {exact(next.data.until)}.</Notice>}
      {failedTries.length > 0 && <ul className="rp-tries small" aria-label="Tries that failed">{failedTries.map((t) => <li key={t.seq} className="op-wrap"><b>Try {t.data.attempt ?? '?'} failed:</b> {String(t.data.error ?? 'no reason was recorded')}</li>)}</ul>}
      {st.data.reviews.map((r) => <Decision key={r.id} r={r} />)}
      {st.data.approvals?.map((a) => <p key={a.reviewId} className="small">Approved by <a href={`#/review/${a.reviewId}`}>{a.by ?? 'a person'}</a>, {exact(a.at)}</p>)}
      <Tabs label="Details of this box" value={at} onChange={(t) => { setTab(t); onTab(t === 'data' ? undefined : t) }} tabs={tabs} />
      {at === 'data' && <>
        {run.purged && <p className="small muted">The data was deleted by the retention rule.</p>}
        <InOut input={b.input ?? asked?.data} inTitle={b.input === null && asked ? 'What the person is asked about' : undefined} noInput={b.status === 'running' ? 'A box keeps its input when it is done.' : undefined} output={b.output} none={b.status === 'failed' ? 'The box failed before it produced a result.' : b.status === 'ok' ? 'The box produced no output.' : 'The box is not done yet.'} />
        {b.status === 'ok' && caseBoxes.data?.boxes.includes(node) && <KeepBoxCase runId={run.id} n={{ nodeId: node, visit }} />}
      </>}
      {at === 'changed' && <><p className="small muted">The fields the box added, changed or left out, compared with what it was given.</p><ChangeList changes={changes} before="Input" after="Output" removed="not passed on" empty={b.status === 'failed' ? 'The box failed, so it produced nothing to compare.' : 'The box changed nothing.'} /></>}
      {at === 'model' && <Conversation step={st.data} calls={models} />}
      {at === 'calls' && <CallList calls={calls} />}
      {at === 'log' && <Log events={events} start={run.startedAt ?? run.createdAt} />}
      {['model', 'calls', 'log'].includes(at) && more.left > 0 && <button type="button" className="sm" disabled={more.busy} onClick={more.load}>{more.busy ? 'Loading' : `Load the next ${Math.min(more.left, 100)} of ${num(more.left)} events`}</button>}
      {at === 'rerun' && <RerunBox key={node} runId={run.id} workflow={run.workflow} nodeId={node} label={meta?.label ?? node} />}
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
function Conversation({ step, calls }: { step: Step; calls: EventRow[] }) {
  // what was added to a prompt shows in its place in the conversation; here is only what cannot be seen there
  const inPlace = new Set(calls.flatMap((c) => (typeof c.data.input?.prompt === 'string' ? sentParts(c.data.input.prompt, step).map((p) => p.kind) : [])))
  const parts = [
    ...step.prompts.map((p) => ({ id: p.id, name: `Prompt ${p.key}, version ${p.version}`, text: p.text })),
    ...step.customerTexts.filter((t) => t.mode === 'replace' || !inPlace.has('customer')).map((t) => ({ id: t.id, name: `${textName(t)} (${t.key})`, text: t.text })),
    ...(inPlace.has('memory') ? [] : step.memories.map((m) => ({ id: m.id, name: 'Memory', text: m.text }))),
  ]
  return (
    <div className="col">
      {(parts.length > 0 || step.typedPrompt) && (
        <section className="rp-parts">
          <h3>The prompt before it was filled in</h3>
          <ul>{step.typedPrompt && <li className="small">A text typed for this rerun, instead of a stored version.</li>}{parts.map((p) => <li key={p.id}><details><summary>{p.name}</summary><pre className="rd-json" tabIndex={0}>{p.text}</pre></details></li>)}</ul>
        </section>
      )}
      {calls.length === 0 && <p className="muted small">No model call is recorded for this box.</p>}
      {calls.map((c, i) => <Talk key={c.seq} call={c} step={step} title={calls.length > 1 ? `Call ${i + 1} of ${calls.length}` : undefined} />)}
    </div>
  )
}

function Talk({ call: c, title, step }: { call: EventRow; title?: string; step?: Step }) {
  const { input, output, error } = c.data
  const answer = typeof output?.text === 'string' ? output.text : output?.object ?? output?.output ?? output
  const say = (who: string, kind: string, body: ReactNode) => <section className="rp-say" data-who={kind}><h4>{who}</h4>{body}</section>
  return (
    <article className="rp-talk" aria-label={title ?? 'Conversation with the model'}>
      {title && <h3>{title}</h3>}
      {input?.system && say('Standing instructions (system)', 'system', <Readable plain value={input.system} />)}
      {typeof input?.prompt === 'string' ? sentParts(input.prompt, step).map((p) => <Fragment key={p.kind}>{
        say(p.kind === 'customer' ? step!.customerTexts.filter((t) => t.mode === 'add').map(textName).join(', ') : p.kind === 'memory' ? 'From memory' : 'Prompt, as it was sent', 'prompt', <Readable plain value={p.text} />)}</Fragment>) : input && say('What was sent', 'prompt', <Readable plain value={input} />)}
      {error ? <Why>{String(error)}</Why> : say(`Answer of ${output?.model ?? input?.model ?? c.data.name ?? 'the model'}`, 'answer', <Readable plain value={answer} none="The answer was not recorded." />)}
      <CallFacts c={c} />
      {input?.schema && <details className="small"><summary className="muted">The form the answer had to have</summary><Code value={input.schema} label="JSON schema" max={240} /></details>}
    </article>
  )
}

const CallFacts = ({ c }: { c: EventRow }) => (
  <>
    <Facts items={[c.data.replayed ? <>answered from the record (it took {dur(c.data.ms)} then)</> : dur(c.data.ms), (c.data.tokensIn > 0 || c.data.tokensOut > 0) && `${num(c.data.tokensIn)} tokens in, ${num(c.data.tokensOut)} out`, c.data.costUsd > 0 && usd(c.data.costUsd), c.data.attempt > 1 && `try ${c.data.attempt}`, c.data.noop && 'not really sent: a stand-in answered']} />
    {/* the gateway waited out a busy provider, or fell back to another model: say so, it explains the time */}
    {(c.data.output?.providerRetries ?? []).map((r: string, i: number) => <p key={i} className="small op-wrap">Provider busy, waited and tried again: {r}</p>)}
    {c.data.output?.fallbackReason && <p className="small op-wrap">Fell back from {c.data.output.requestedModel} to {c.data.output.model}: {c.data.output.fallbackReason}</p>}
  </>
)

/** Any other call: what was sent and what came back. */
function CallBody({ c, step }: { c: EventRow; step?: Step }) {
  if (c.type === 'call.model') return <Talk call={c} step={step} />
  const { input, output, error } = c.data
  return <><CallFacts c={c} />{error && <Why>{String(error)}</Why>}<InOut input={input} output={typeof output === 'string' ? parsedJson(output) ?? output : output} inTitle="What was sent" outTitle="What came back" none={error ? 'The call failed.' : 'Nothing came back.'} /></>
}
const CallList = ({ calls }: { calls: EventRow[] }) => (
  <ul className="rp-calls" aria-label="Outside calls of this box">
    {calls.map((c) => (
      <li key={c.seq}><details><summary><b>{EVENT_WORDS[c.type] ?? c.type}</b> <span className="op-wrap">{String(c.data.name ?? '')}</span><span className="muted op-num">{c.data.error ? 'failed · ' : ''}{dur(c.data.replayed ? 0 : c.data.ms)}{c.data.costUsd ? ` · ${usd(c.data.costUsd)}` : ''}</span></summary><div className="col"><CallBody c={c} /></div></details></li>
    ))}
  </ul>
)
const Log = ({ events, start }: { events: EventRow[]; start: string }) => (
  <>
    <p className="small muted">Everything the system recorded for this box, in order. Times are from the start of the run.</p>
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
      <Facts items={[EVENT_WORDS[`call.${span.kind === 'database' ? 'connection' : span.kind}`], <>made by {box}</>, <span className="muted">at {exact(span.start)}</span>]} />
      {one.error && !one.data ? <ErrorState what="this call" error={one.error} retry={one.reload} /> : !one.data ? <Skeleton rows={5} label="Loading the call" /> : c ? <CallBody c={c} step={one.data} /> : <p className="muted">{ctx.run.run.purged ? 'The data of this call was deleted by the retention rule.' : 'This call is not in the record.'}</p>}
    </div>
  )
}

// ---- a for-each and its items ---------------------------------------------------------------------------------------

export function LoopPane({ ctx, span }: { ctx: Ctx; span: Span }) {
  const total = span.count ?? span.children.length + (span.hidden ?? 0)
  const bad = span.children.filter((c) => c.state === 'failed')
  return (
    <div className="rp">
      <Head icon={<KindIcon kind="for-each" />} title={ctx.label(span.name)} status={statusOf(span)} />
      <Facts items={[`${plural(total, 'item')} in the list`, bad.length > 0 && `${num(bad.length)} failed`, times(span), span.costUsd > 0 && usd(span.costUsd)]} />
      {span.error && <Why>{span.error}</Why>}
      <p className="small muted">This box goes through a list and runs the boxes inside it once for each item. Pick an item to see what came in and out for it.</p>
      {total === 0 ? <p className="muted">The list was empty, so nothing ran.</p> : (
        <ul className="rp-items" aria-label="Items">
          {span.children.slice(0, 200).map((c) => (
            <li key={c.id}><button type="button" data-state={c.state} onClick={() => ctx.select(c)}><b>Item {(c.item ?? 0) + 1}</b><StatusPill status={statusOf(c)} label={c.state === 'waiting' ? 'Waiting' : undefined} /><span className="op-wrap small">{c.error ?? c.children.map((b) => ctx.label(b.name)).join(', ')}</span><span className="op-num muted small">{dur(c.ms)}{c.costUsd ? ` · ${usd(c.costUsd)}` : ''}</span></button></li>
          ))}
        </ul>
      )}
      {total > Math.min(200, span.children.length) && <p className="small muted">Shown here: {num(Math.min(200, span.children.length))} of {num(total)}. Open the for-each in the list to load the others.</p>}
    </div>
  )
}

export function ItemPane({ ctx, span, loop }: { ctx: Ctx; span: Span; loop?: Span }) {
  const boxes = span.children.filter((c) => c.kind === 'box')
  const first = boxes[0]
  const last = boxes.at(-1)
  const url = (b?: Span) => (b ? stepUrl(ctx.run.run.id, b.node!, b.visit!) : null)
  const a = useGet<Step>(url(first))
  const z = useGet<Step>(url(last), { every: last && last.end === null ? ctx.every : undefined })
  const total = loop?.count
  return (
    <div className="rp">
      <Head icon={<Icon name="list" />} title={<>{nameOf(span, ctx.label)}{total ? <span className="muted"> of {num(total)}</span> : null}</>} status={statusOf(span)} />
      <Facts items={[`in ${ctx.label(span.name)}`, times(span), span.costUsd > 0 && usd(span.costUsd)]} />
      {span.error && <Why>{span.error}</Why>}
      <ol className="rp-path" aria-label="Boxes this item went through">{boxes.map((b) => <li key={b.id}><button type="button" className="sm" onClick={() => ctx.select(b)}>{b.state === 'failed' && <Icon name="xCircle" size={14} />}{ctx.label(b.name)}{b.exit ? <span className="muted">: {b.exit}</span> : null}</button></li>)}</ol>
      {(a.error && !a.data) || (z.error && !z.data) ? <ErrorState what="this item" error={(a.error ?? z.error)!} retry={() => { a.reload(); z.reload() }} /> : !a.data || !z.data ? <Skeleton rows={5} label="Loading the item" />
        : <InOut input={a.data.box.input} output={z.data.box.output} none={span.state === 'failed' ? 'This item failed before it had a result.' : 'There is no result.'} />}
    </div>
  )
}

/** A wait that no box did anything in. */
export function PausePane({ ctx, span }: { ctx: Ctx; span: Span }) {
  const f = span.waitFor
  const words = f ? (span.end === null ? (f.until ? `Goes on by itself on ${exact(f.until)}.` : 'It goes on when that is over.') : f.expired && f.kind !== 'time' ? 'Nothing came in time.' : '') : span.kind === 'pause' ? `A try of ${ctx.label(span.name)} failed, and the box is set to try again later. Nothing works in the meantime, and it costs nothing.` : 'The run was ready to go on, and no worker was free yet. When this is long or often, more workers help.'
  return <div className="rp"><Head icon={<Icon name="clock" />} title={nameOf(span, ctx.label)} status={span.end === null ? 'waiting' : undefined} /><Facts items={[dur(span.ms), <span className="muted">from {exact(span.start)}{span.end ? ` to ${exact(span.end)}` : ''}</span>]} />{words && <p>{words}</p>}{f?.kind === 'child' && <RunCalls ctx={ctx} at={span} />}{(f?.kind === 'message' || span.end === null) && <RunMail ctx={ctx} />}</div>
}
