import { useEffect, useState } from 'react'
import { ApiError, GET, POST } from '../api'
import { Button, Field, LinkButton, Notice, Select, toast } from '../ui'
import { EmptyState, plural, useQuery } from '../operate-ui'
import { SAID, reasonWords, type Graded, type Version } from '../judge-words'
import { Answers, ReadText, RunSelect, Waiting, useJudgeRuns, useStepBox, type Judge } from './JudgeBits'
import { Said } from './RunMark'

const calls = (v: Version) => (v.kind === 'sources' ? 2 : v.settings.votes)

/** One judge on one run: every question with its answer. Nothing is asked before the person presses the button. */
export function JudgeTry({ j }: { j: Judge }) {
  const Q = useQuery()
  const list = useJudgeRuns(j)
  const run = Q.get('run') || list.runs?.[0]?.id || ''
  const v = j.versions.find((x) => String(x.version) === Q.get('version')) ?? j.versions.find((x) => x.version === j.currentVersion)!
  if (!list.runs) return <Waiting what="the runs" error={list.error} retry={list.reload} />
  if (!run) return <EmptyState title="No run to try it on">This judge reads finished runs of its workflow. Once one went through, you can try the judge on it here.</EmptyState>
  return (
    <>
      <div className="jd-pick">
        <RunSelect label="Run" runs={list.runs} value={run} onChange={(id) => Q.set({ run: id })} />
        {j.versions.length > 1 && (
          <Field label="Version"><Select value={v.version} onChange={(e) => Q.set({ version: e.target.value })}>
            {j.versions.map((x) => <option key={x.version} value={x.version}>Version {x.version}{x.version === j.currentVersion ? ', in use' : x.draft ? ', a draft' : ''}</option>)}
          </Select></Field>
        )}
      </div>
      <OneRun key={`${run}/${v.version}`} j={j} v={v} run={run} />
    </>
  )
}

function OneRun({ j, v, run }: { j: Judge; v: Version; run: string }) {
  const step = useStepBox(run, j.nodeId)
  const [graded, setGraded] = useState<Graded | null>()
  const [busy, setBusy] = useState(false)
  const [refused, setRefused] = useState<string>()
  useEffect(() => {
    let alive = true
    GET<Graded[]>(`/v1/judges/${j.id}/verdicts?runId=${run}&version=${v.version}&limit=1`).then((r) => alive && setGraded(r[0] ?? null), () => alive && setGraded(null))
    return () => { alive = false }
  }, [j.id, run, v.version])
  const ask = async () => {
    setBusy(true)
    setRefused(undefined)
    try {
      setGraded(await POST<Graded>(`/v1/judges/${j.id}/grade`, { runId: run, version: v.version, ...(graded ? { force: true } : {}) }))
    } catch (e) {
      if (e instanceof ApiError && e.status < 500) setRefused(e.message)
      else toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }
  if (!step.data) return <Waiting what="this run" error={step.error} retry={step.reload} />
  const votes = graded ? graded.votes.filter((x) => x === graded.verdict).length : 0
  const warned = graded?.warnings.filter((w) => !v.checks.some((c) => c.id === w)) ?? []
  const open = <LinkButton size="sm" variant="quiet" href={`#/runs/${run}?box=${encodeURIComponent(j.nodeId)}`}>Open the run</LinkButton>
  const cost = <span className="small muted">Asks {v.model}{v.settings.otherModels.length ? ` and ${plural(v.settings.otherModels.length, 'other model')}` : ''} {calls(v) === 1 ? 'once' : `${calls(v)} times`}.</span>
  return (
    <div className="jd-read">
      <section className="jd-section" aria-label="What the judge says" aria-live="polite">
        {graded ? (
          <>
            <div className="jd-head"><h2><Said look={SAID[graded.verdict]} /></h2><span className="row"><Button size="sm" loading={busy} onClick={ask}>Ask again</Button>{open}</span></div>
            {graded.votes.length > 1 && <p className="small muted">{votes} of {graded.votes.length} times it said {SAID[graded.verdict].word.toLowerCase()}.</p>}
            {(!graded.answers || graded.verdict === 'unsure') && graded.reason && <p>{reasonWords(graded.reason)}</p>}
            <Answers v={v} graded={graded} />
            {warned.map((w) => <Notice key={w} tone="warn">{w}</Notice>)}
          </>
        ) : graded === null ? (
          <>
            <h2>Not read yet</h2>
            <p className="muted">Ask the judge, and you see {v.kind === 'plain' ? 'what it says and why' : v.kind === 'sources' ? 'every claim of the text with the words of the source' : 'every question with its answer and the words it rests on'}.</p>
            <div className="row"><Button variant="primary" icon="gauge" loading={busy} onClick={ask}>Ask the judge</Button>{open}</div>
            {cost}
          </>
        ) : <Waiting what="what the judge said" />}
        {refused && <Notice tone="bad">{refused}</Notice>}
      </section>
      <ReadText box={step.data.box} v={v} graded={graded ?? undefined} />
    </div>
  )
}
