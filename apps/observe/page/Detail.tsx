import { useEffect, useRef, useState } from 'react'
import type { Span, TraceSummary } from '../src/store.ts'
import { Problem } from './App.tsx'
import { call, useGet } from './api.ts'
import { State } from './Explorer.tsx'
import { Icon } from './icons.tsx'
import { marks, rowsOf, type Row } from './tree.ts'
import { count, moment, money, readable, stateOf, time } from './words.ts'

const KIND_WORDS: Record<string, string> = { agent: 'Agent', model: 'Model call', tool: 'Tool', retrieval: 'Search', step: 'Step' }

function Timeline({ rows, root, picked, onPick, closed, setClosed }: { rows: Row[]; root: string; picked: string; onPick: (id: string) => void; closed: ReadonlySet<string>; setClosed: (c: Set<string>) => void }) {
  const from = Math.min(...rows.map((r) => r.from))
  const ticks = marks(Math.max(...rows.map((r) => r.to)) - from)
  const end = ticks.at(-1)!
  const at = (ms: number) => `${((ms - from) / end) * 100}%`
  const toggle = (id: string) => { const c = new Set(closed); if (!c.delete(id)) c.add(id); setClosed(c) }
  return (
    <div className="timeline">
      <div className="scale" aria-hidden="true"><span /><div>{ticks.map((t) => <span key={t} style={{ left: `${(t / end) * 100}%` }}>{end < 1000 ? `${t}ms` : `${Number((t / 1000).toFixed(2))}s`}</span>)}</div></div>
      <ol>{rows.map(({ span, depth, children, ...r }) => {
        const [look, word] = stateOf(span, 0)
        const tone = look === 'error' ? 'error' : look === 'quiet' ? 'quiet' : span.kind === 'model' ? 'model' : span.id === root ? 'root' : 'ok'
        // the time stands after its bar, before it when the bar ends at the edge, and in it when the bar fills the line
        const where = (r.to - from) / end <= 0.78 ? 'after' : (r.from - from) / end >= 0.25 ? 'before' : 'inside'
        return (
          <li key={span.id} className={span.id === picked ? 'on' : undefined}>
            <div className="step" style={{ paddingLeft: Math.min(depth, 8) * 16 }}>
              {children ? <button className="fold" aria-expanded={!closed.has(span.id)} aria-label={`Steps of ${span.name}`} onClick={() => toggle(span.id)}><Icon name={closed.has(span.id) ? 'right' : 'down'} size={14} /></button> : <span className="fold" />}
              <button className="name" aria-pressed={span.id === picked} onClick={() => onPick(span.id)} title={span.name}><i className={tone} />{span.name}{look !== 'ok' && <span className="sr">, {word}</span>}</button>
            </div>
            <div className="lane" onClick={() => onPick(span.id)}>
              {ticks.map((t) => <i key={t} style={{ left: `${(t / end) * 100}%` }} />)}
              <b className={tone} style={{ left: at(r.from), width: `max(3px, ${((r.to - r.from) / end) * 100}%)` }} />
              <span className={where === 'inside' ? `inside ${tone}` : undefined} style={where === 'after' ? { left: `calc(${at(r.to)} + 6px)` } : { right: `calc(100% - ${at(where === 'inside' ? r.to : r.from)} + 6px)` }}>{span.endedAt === null ? word : time(r.to - r.from)}</span>
            </div>
          </li>
        )
      })}</ol>
      <p className="legend"><i className="model" />Model call<i className="ok" />Other step<i className="error" />Failed</p>
    </div>
  )
}

function Text({ title, value, bad }: { title: string; value: unknown; bad?: boolean }) {
  const [copied, setCopied] = useState(false)
  if (value === null || value === undefined || value === '') return null
  const text = readable(value)
  const copy = () => navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500) }, () => {})
  return <section className="text"><div><h3>{title}</h3><button className="bare" onClick={copy}><Icon name="copy" size={14} />{copied ? 'Copied' : 'Copy'}</button></div><pre className={bad ? 'bad' : undefined} tabIndex={0} aria-label={title}>{text}</pre></section>
}

function Facts({ s }: { s: Span }) {
  const facts: [string, string | null][] = [
    ['Kind', KIND_WORDS[s.kind] ?? s.kind], ['Time', s.endedAt === null ? null : time(s.endedAt - s.startedAt)], ['Model', s.model],
    ['Tokens', s.tokensIn === null && s.tokensOut === null ? null : `${count(s.tokensIn ?? 0)} in, ${count(s.tokensOut ?? 0)} out`], ['Cost', s.costUsd === null ? null : money(s.costUsd)],
  ]
  return <dl className="facts">{facts.map(([k, v]) => v && <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
}

export function Detail({ base, id, back, onChange }: { base: string; id: string; back: string; onChange: () => void }) {
  const path = `${base}/traces/${encodeURIComponent(id)}`
  const [live, setLive] = useState(true)
  const { data: t, error, again } = useGet<TraceSummary & { spans: Span[] }>(path, live ? 5_000 : 0)
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set())
  const [picked, setPicked] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const head = useRef<HTMLHeadingElement>(null)
  // a run that is over does not change any more
  useEffect(() => { if (t) setLive(t.status === 'running') }, [t])
  useEffect(() => { head.current?.focus({ preventScroll: true }) }, [!t])
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('dialog[open]') && !(e.target as HTMLElement).matches('input, select')) location.hash = back }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [back])

  const flag = async () => {
    setBusy(true); setProblem('')
    try { await call('PUT', `${path}/flag`, { flagged: !t!.flaggedAt }); again(); onChange() } catch (e) { setProblem((e as Error).message) }
    setBusy(false)
  }
  const close = <a className="button bare" href={back} aria-label="Close this run"><Icon name="close" /></a>
  if (!t) return <aside className="panel" aria-label="Run"><div className="panel-head"><h2 tabIndex={-1}>{error ? 'This run cannot be shown' : 'Loading run'}</h2>{close}</div>{error && <Problem text={error} again={again} />}</aside>

  const root = t.spans.find((s) => s.parentId === null) ?? t.spans[0]!
  const span = t.spans.find((s) => s.id === picked) ?? root
  const whole = span === root
  return (
    <aside className="panel" aria-label={`Run ${t.name}`}>
      <div className="panel-head"><h2 ref={head} tabIndex={-1}>{t.name}</h2><State t={t} now={Date.now()} />{close}</div>
      <p className="quiet">{moment(t.startedAt)}{t.latencyMs !== null && `, ${time(t.latencyMs)}`}, {money(t.costUsd)}, {count(t.tokensIn + t.tokensOut)} tokens{t.failedSteps > 0 && t.status !== 'error' && `, ${t.failedSteps} failed ${t.failedSteps === 1 ? 'step' : 'steps'}`}</p>
      <h3>Trace timeline</h3>
      <Timeline rows={rowsOf(t.spans, closed, Date.now())} root={root.id} picked={span.id} onPick={setPicked} closed={closed} setClosed={setClosed} />
      {t.steps > t.spans.length && <p className="quiet">The first {count(t.spans.length)} of {count(t.steps)} steps are shown.</p>}
      {!whole && <div className="panel-sub"><h3>{span.name}</h3><button className="bare" onClick={() => setPicked('')}>Back to the whole run</button></div>}
      {!whole && <Facts s={span} />}
      <Text title="Error" value={whole ? t.error : span.error} bad />
      <Text title="Input" value={span.input} />
      <Text title="Output" value={span.output} />
      <Text title="Details" value={span.metadata} />
      {problem && <Problem text={problem} />}
      <div className="actions"><button disabled={busy} onClick={flag}><Icon name="flag" />{t.flaggedAt ? 'Remove flag' : 'Flag for review'}</button>{t.flaggedAt && <span className="quiet">Flagged by {t.flaggedBy}</span>}</div>
    </aside>
  )
}
