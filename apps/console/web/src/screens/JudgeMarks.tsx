import { useEffect, useMemo, useState } from 'react'
import { GET, useGet } from '../api'
import { Button, LinkButton } from '../ui'
import { EmptyState, plural, useQuery } from '../operate-ui'
import { SAID, asRead, type Graded } from '../judge-words'
import { ReadText, RunSelect, Waiting, judgeHref, useJudgeRuns, useStepBox, type Judge } from './JudgeBits'
import { RunMark, Said, markUrl, type Marks } from './RunMark'

const AT_ONCE = 4
const LOOKED = 40

/** Which of these runs this person has marked, on the step or as a whole. Read a few at a time. */
function useMine(ids: string[], node: string) {
  const [mine, setMine] = useState<Record<string, boolean>>({})
  const key = ids.join()
  useEffect(() => {
    let alive = true
    const look = async () => {
      for (let i = 0; i < ids.length && alive; i += AT_ONCE) {
        const part = await Promise.all(ids.slice(i, i + AT_ONCE).map(async (id) => {
          const marks = await Promise.all([GET<Marks>(markUrl(id, node)), GET<Marks>(markUrl(id))]).catch(() => [])
          return [id, marks.some((m) => m.mine)] as const
        }))
        if (alive) setMine((m) => ({ ...Object.fromEntries(part), ...m }))
      }
    }
    void look()
    return () => { alive = false }
  }, [key, node])
  return { mine, set: (id: string) => setMine((m) => ({ ...m, [id]: true })) }
}

/** One run after another, for a person to say good or bad. What the judge thinks comes after the mark, never before. */
export function JudgeMarks({ j }: { j: Judge }) {
  const Q = useQuery()
  const list = useJudgeRuns(j)
  const runs = useMemo(() => (list.runs ?? []).slice(0, LOOKED), [list.runs])
  const ids = useMemo(() => runs.map((r) => r.id), [runs])
  const { mine, set } = useMine(ids, j.nodeId)
  const open = ids.filter((id) => mine[id] === false)
  const looked = ids.every((id) => id in mine)
  const run = Q.get('run') || open[0] || ''
  // the choice goes in the address, so that marking a run does not take it off the screen
  useEffect(() => { if (!Q.get('run') && open[0]) Q.set({ run: open[0] }) }, [open[0]])
  if (!list.runs) return <Waiting what="the runs" error={list.error} retry={list.reload} />
  if (!runs.length) return <EmptyState title="No run to mark yet">Finished runs of this workflow show up here, one after another.</EmptyState>
  const next = open.find((id) => id !== run)
  const done = ids.filter((id) => mine[id]).length
  if (!run) return looked ? <EmptyState title="You marked every recent run" action={<LinkButton variant="primary" href={judgeHref(j.id, 'agreement')}>See how well the judge agrees</LinkButton>}>New runs show up here when they finish.</EmptyState> : <Waiting what="the runs you have not marked" />
  return (
    <>
      <div className="jd-pick">
        <RunSelect label="Run" runs={runs} value={run} onChange={(id) => Q.set({ run: id })} />
        <span className="small muted">{looked ? `You marked ${done} of the last ${plural(ids.length, 'run')}.` : 'Looking for the runs you marked.'}</span>
      </div>
      <OneRun key={run} j={j} run={run} onMarked={() => set(run)} next={next ? () => Q.set({ run: next }) : undefined} marked={!!mine[run]} />
    </>
  )
}

function OneRun({ j, run, onMarked, next, marked }: { j: Judge; run: string; onMarked: () => void; next?: () => void; marked: boolean }) {
  const step = useStepBox(run, j.nodeId)
  const v = j.versions.find((x) => x.version === j.currentVersion)!
  const judged = useGet<Graded[]>(marked ? `/v1/judges/${j.id}/verdicts?runId=${run}&limit=1` : null).data?.[0]
  if (!step.data) return <Waiting what="this run" error={step.error} retry={step.reload} />
  return (
    <div className="jd-read">
      <ReadText box={step.data.box} v={v} />
      <div className="jd-section">
        <RunMark id={run} node={j.nodeId} ask="Is this good?" onMarked={onMarked} />
        {marked && judged && <p>The judge said <Said look={SAID[judged.verdict]} />. <a href={judgeHref(j.id, 'try', { run })}>See why</a></p>}
        {marked && (next ? <div className="row"><Button variant="primary" iconRight="arrowRight" onClick={next}>Next run</Button></div>
          : <div className="row"><LinkButton variant="primary" href={judgeHref(j.id, 'agreement')}>See how well the judge agrees</LinkButton></div>)}
        <details><summary>What came in</summary><div className="jd-text">{asRead(step.data.box.input)}</div></details>
      </div>
    </div>
  )
}
