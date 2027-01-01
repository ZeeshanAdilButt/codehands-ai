import { useState } from 'react'
import { ApiError, POST, useGet } from '../api'
import { Button, LinkButton, Notice, toast } from '../ui'
import { EmptyState, ago, plural, short, useQuery } from '../operate-ui'
import { asRead, atPlace, type Version } from '../judge-words'
import { ReadText, RunSelect, Waiting, useJudgeRuns, useStepBox, type Judge } from './JudgeBits'
import { playgroundLink } from './Playground'

interface Compared { result: 'a' | 'b' | 'tie'; lengthA: number; lengthB: number; answers: { first: string; better: 'first' | 'second' | 'same'; reason: string }[]; warnings: string[]; cached: boolean }

/** Which of two outputs is better, by the questions of the judge. Both have to answer the same thing. */
export function JudgeCompare({ j }: { j: Judge }) {
  const Q = useQuery()
  const list = useJudgeRuns(j)
  const v = j.versions.find((x) => x.version === j.currentVersion)!
  const a = Q.get('a')
  const from = useGet<{ run: { id: string; parentRunId?: string | null }; replays: { id: string; status: string; createdAt: string }[] }>(a ? `/v1/runs/${a}?view=summary` : null)
  if (v.kind !== 'checklist') return <EmptyState title="This judge cannot compare">Only a judge with a list of questions can say which of two texts is better.</EmptyState>
  if (!list.runs) return <Waiting what="the runs" error={list.error} retry={list.reload} />
  const made = a && from.data?.run.id === a ? from.data.replays.filter((r) => r.status === 'finished').map((r) => ({ id: r.id, about: `Made from it, ${short(r.id)}`, createdAt: r.createdAt, customer: null })) : []
  const others = [...made, ...list.runs.filter((r) => r.id !== a)]
  // the newest output made from the first one is what a person nearly always wants beside it
  const b = Q.get('b') || made[0]?.id || ''
  return (
    <>
      <p className="muted">Pick two outputs for the same input, such as a run and one you made from it with another prompt.</p>
      <div className="jd-pick">
        <RunSelect label="First output" runs={list.runs} value={a} onChange={(id) => Q.set({ a: id, b: undefined })} />
        {a && <RunSelect label="Second output" runs={others} value={b} onChange={(id) => Q.set({ b: id })} />}
      </div>
      {a && !made.length && from.data?.run.id === a && !b && <p className="small">Nothing was made from this run yet. <a href={playgroundLink(j.workflow, { run: a, step: j.nodeId })}>Test a change</a> on it, and the new output shows up here.</p>}
      {a && b && <Pair key={`${a}/${b}`} j={j} v={v} a={a} b={b} />}
    </>
  )
}

function Pair({ j, v, a, b }: { j: Judge; v: Version; a: string; b: string }) {
  const [one, two] = [useStepBox(a, j.nodeId), useStepBox(b, j.nodeId)]
  const [r, setR] = useState<Compared>()
  const [busy, setBusy] = useState(false)
  const [refused, setRefused] = useState<string>()
  if (!one.data || !two.data) return <Waiting what="the two outputs" error={one.error ?? two.error} retry={() => { one.reload(); two.reload() }} />
  const about = v.settings.about
  // a place in another step is not loaded here: then the server decides
  const sides = about && /^(input|output)/.test(about) ? [one, two].map((s) => asRead(atPlace(s.data!.box, about))) : []
  const other = sides.length === 2 && sides[0] !== sides[1]
  const ask = async () => {
    setBusy(true)
    setRefused(undefined)
    try { setR(await POST<Compared>(`/v1/judges/${j.id}/compare-runs`, { runA: a, runB: b })) } catch (e) {
      if (e instanceof ApiError && e.status < 500) setRefused(e.message)
      else toast((e as Error).message, true)
    } finally { setBusy(false) }
  }
  const name = (first: string, better: string) => (better === 'same' ? 'Neither is clearly better' : (first === a) === (better === 'first') ? 'The first is better' : 'The second is better')
  return (
    <>
      {other ? <Notice tone="warn">These two runs got different input, so neither can be the better answer. Pick two outputs for the same input.</Notice> : r ? (
        <section className="jd-section" aria-label="Which is better" aria-live="polite">
          <h2>{r.result === 'tie' ? 'Neither is clearly better' : r.result === 'a' ? 'The first one is better' : 'The second one is better'}</h2>
          {r.answers.length > 0 ? (
            <ul className="jd-rows">{[...r.answers].sort((x, y) => Number(y.first === a) - Number(x.first === a)).map((x, i) => <li key={i}><div className="jd-what"><span>When it read the {x.first === a ? 'first' : 'second'} one first: {name(x.first, x.better).toLowerCase()}.</span>{x.reason && <span className="small muted">{x.reason}</span>}</div></li>)}</ul>
          ) : <p>The two texts are the same.</p>}
          {r.warnings.map((w) => <Notice key={w} tone="warn">{w.replace(/^the /, 'The ')}.</Notice>)}
          <p className="small muted">{r.lengthA.toLocaleString()} and {plural(r.lengthB, 'character')}. Better than the other one does not mean good: try the judge on it to see that.</p>
        </section>
      ) : (
        <div className="row"><Button variant="primary" loading={busy} onClick={ask}>Which one is better?</Button><span className="small muted">Asks {v.model} twice, with the places changed. One wins only when both answers agree.</span></div>
      )}
      {refused && <Notice tone="bad">{refused}</Notice>}
      <div className="jd-read">
        <ReadText box={one.data.box} v={v} title="First output" />
        <ReadText box={two.data.box} v={v} title="Second output" />
      </div>
      <div className="row"><LinkButton size="sm" variant="quiet" href={`#/runs/${a}`}>Open the first run</LinkButton><LinkButton size="sm" variant="quiet" href={`#/runs/${b}`}>Open the second run</LinkButton></div>
    </>
  )
}
