import { useState } from 'react'
import { go, useGet, useHash } from '../api'
import { Button, Icon, LinkButton, PageHeader, Tabs } from '../ui'
import { Async, EmptyState, plural, useQuery, useStepNames } from '../operate-ui'
import { trustOf } from '../judge-words'
import { judgeHref, type Judge, type JudgeRow } from './JudgeBits'
import { JudgeCompare } from './JudgeCompare'
import { NewJudge } from './JudgeForm'
import { JudgeMarks } from './JudgeMarks'
import { JudgeQuestions } from './JudgeQuestions'
import { JudgeTrust } from './JudgeTrust'
import { JudgeTry } from './JudgeTry'
import { QualityHead } from './QualityHead'
import { useWorkflowNames } from '../workflow-names'
import '../judges.css'

/** `#/judges` is the list, `#/judges/<id>` one judge. */
export function Judges() {
  const id = /^\/judges\/([^/?]+)/.exec(useHash())?.[1]
  return id ? <JudgePage key={id} id={decodeURIComponent(id)} /> : <JudgeList />
}

function JudgeList() {
  const { nameOf } = useWorkflowNames()
  const list = useGet<JudgeRow[]>('/v1/judges')
  const [adding, setAdding] = useState(false)
  const all = list.data ?? []
  const steps = useStepNames(all.map((j) => j.workflow))
  const trust = all.map(trustOf)
  const [off, few] = [all.filter((_, i) => trust[i]!.level === 'no'), trust.filter((t) => t.level === 'few').length]
  const says = !list.data ? undefined
    : !all.length ? 'A judge is a model that reads what a step wrote and answers your questions about it.'
    : off.length ? `${off.map((j) => j.name).join(' and ')} should not be relied on.`
    : few ? `${few} of ${plural(all.length, 'judge')} not shown to agree with people yet.` : `${all.length === 1 ? 'Your judge agrees' : `All ${all.length} judges agree`} with people.`
  const add = <Button variant="primary" onClick={() => setAdding(true)}>Add a judge</Button>
  return (
    <>
      <QualityHead tab="judges" says={says} actions={all.length ? add : undefined} />
      <Async state={list} what="judges" rows={4}>{() => !all.length ? (
        <EmptyState title="No judges yet" action={add}>Use one for texts that have no single right answer, such as a reply, a lesson or a report. Start from a ready checklist, try it on a run, and see how well it agrees with people.</EmptyState>
      ) : (
        <ul className="ql" aria-label="Judges">
          {all.map((j, i) => {
            const t = trust[i]!
            const c = j.latest
            const right = c && c.confusion.pass_pass + c.confusion.fail_fail
            return (
              <li key={j.id} className="ql-row">
                <span className="ql-what">
                  <a className="jd-name" href={judgeHref(j.id)}><b>{j.name}</b></a>
                  <span className="small muted">{steps(j.workflow, j.nodeId)}, in {nameOf(j.workflow)}</span>
                </span>
                <span className="ql-num" data-bad={t.level === 'no'}>
                  <b className="row" style={{ gap: 6 }}><Icon name={t.icon} size={15} />{t.word}</b>
                  <span className="small muted">{c?.samples ? `The same on ${right} of ${plural(c.samples, 'marked run')}` : 'No numbers yet'}</span>
                </span>
                <span className="jd-open"><LinkButton size="sm" href={judgeHref(j.id)} aria-label={`Open ${j.name}`}>Open</LinkButton></span>
              </li>
            )
          })}
        </ul>
      )}</Async>
      {adding && <NewJudge onClose={() => setAdding(false)} onCreated={(id) => go(judgeHref(id, 'try').slice(1))} />}
    </>
  )
}

type View = 'questions' | 'try' | 'agreement' | 'compare'
const VIEWS: [View, string][] = [['questions', 'Questions'], ['try', 'Try it'], ['agreement', 'Agreement'], ['compare', 'Compare']]

function JudgePage({ id }: { id: string }) {
  const { nameOf } = useWorkflowNames()
  const Q = useQuery()
  const one = useGet<Judge>(`/v1/judges/${encodeURIComponent(id)}`)
  const j = one.data
  const steps = useStepNames([j?.workflow])
  const tab = Q.get('tab')
  const marking = tab === 'mark'
  const view = VIEWS.find(([v]) => v === tab)?.[0] ?? 'questions'
  const t = j && trustOf(j)
  return (
    <>
      <PageHeader title={marking ? 'Mark runs' : j?.name ?? 'Judge'}
        breadcrumbs={[{ label: 'Quality', href: '#/judges' }, ...(marking && j ? [{ label: j.name, href: judgeHref(id, 'agreement') }] : [])]}
        description={j && t ? (marking ? 'Say what you think of each one. What the judge thinks comes after your mark.' : <>{steps(j.workflow, j.nodeId)}, in {nameOf(j.workflow)}. <a href={judgeHref(id, 'agreement')}>{t.word}</a>.</>) : undefined}
        actions={j && !marking ? <LinkButton icon="pencil" href={judgeHref(id, 'mark')}>Mark runs</LinkButton> : undefined} />
      {!marking && <Tabs label="Judge" value={view} onChange={(v) => go(judgeHref(id, v).slice(1))} tabs={VIEWS} />}
      <Async state={one} what="this judge" rows={6}>{() => (marking ? <JudgeMarks j={j!} />
        : view === 'try' ? <JudgeTry j={j!} />
        : view === 'agreement' ? <JudgeTrust j={j!} reload={one.reload} />
        : view === 'compare' ? <JudgeCompare j={j!} />
        : <JudgeQuestions j={j!} reload={one.reload} />)}</Async>
    </>
  )
}
