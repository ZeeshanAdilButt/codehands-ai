import { useState } from 'react'
import { POST, useGet } from '../api'
import { PageHead, Spinner } from '../ui'
import { Async, EmptyState, Meter, Section, Tag, WorkflowSelect, ago, exact, num, plural, short, useAct } from '../operate-ui'

interface Confusion { pass_pass: number; pass_fail: number; fail_pass: number; fail_fail: number }
interface Cal { id: string; version: number; samples: number; agreement: number | null; kappa: number | null; confusion: Confusion; warning: boolean; disagreements: { runId: string; human: 'pass' | 'fail'; judge: 'pass' | 'fail'; reason: string | null }[]; createdAt: string }
interface Judge { id: string; workflow: string; nodeId: string; name: string; model: string; minAgreement: number; minSamples: number; currentVersion: number; active: boolean; latest: Cal | null }

export function Judges() {
  const list = useGet<Judge[]>('/v1/judges')
  const warnings = useGet<any[]>('/v1/judges/warnings')
  const { busy, act } = useAct(() => (list.reload(), warnings.reload()))
  const [open, setOpen] = useState<string>()
  return (
    <>
      <PageHead title="Judges" sub={"A judge is a second model that grades what a box produced. Trust it only as far as it agrees with your own marks."} />
      {warnings.data && warnings.data.length > 0 && <div className="notice warn" role="status"><b>{plural(warnings.data.length, 'judge')} agree{warnings.data.length === 1 ? 's' : ''} with you less than needed.</b> {warnings.data.map((w) => w.message).join(' ')}</div>}
      <Section flush id="judges" title="Your judges">
        <Async state={list} what="judges" rows={4}>{() => list.data!.length === 0 ? (
          <EmptyState title="No judges yet">A judge grades one box of one workflow, for example "did the read box get the quantity right?". Add one below, then mark a handful of runs as pass or fail so it can be checked.</EmptyState>
        ) : (
          <ul className="op-cards" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
            {list.data!.map((j) => (
              <li key={j.id}><div className="op-rowcard">
                <span className="top"><span className="col" style={{ gap: 0 }}><b>{j.name}</b><span className="small muted">Grades box <b>{j.nodeId}</b> of {j.workflow} with {j.model}</span></span>
                  {j.latest ? <Tag tone={j.latest.warning ? 'w' : j.latest.samples < j.minSamples ? 'n' : 'g'}>{j.latest.warning ? 'Disagrees too often' : j.latest.samples < j.minSamples ? 'Too few marks to tell' : 'Agrees with you'}</Tag> : <Tag>Not checked yet</Tag>}</span>
                {j.latest && j.latest.agreement !== null ? (
                  <span className="row"><Meter value={j.latest.agreement} label={`Agrees with you ${Math.round(j.latest.agreement * 100)} percent of the time; needs ${Math.round(j.minAgreement * 100)}`} tone={j.latest.agreement >= j.minAgreement ? 'g' : 'w'} /><b className="op-num">{Math.round(j.latest.agreement * 100)}%</b><span className="small muted">agreement on {plural(j.latest.samples, 'marked run')}. Needs {Math.round(j.minAgreement * 100)}% and at least {j.minSamples} runs. Checked {ago(j.latest.createdAt)}.</span></span>
                ) : <span className="small muted">{j.latest ? `No marked runs yet. Needs at least ${j.minSamples}.` : `Press Check against my marks. It needs at least ${j.minSamples} runs you marked as pass or fail (open a run and use Mark as pass or fail), or that a reviewer answered.`}</span>}
                <span className="row">
                  <button className="sm" disabled={busy === j.id} onClick={() => act(j.id, () => POST(`/v1/judges/${j.id}/calibrate`, {}), 'Checked against your marks.')}>{busy === j.id ? <><Spinner /> Checking</> : 'Check against my marks'}</button>
                  {j.latest && <button className="sm" aria-expanded={open === j.id} onClick={() => setOpen(open === j.id ? undefined : j.id)}>{open === j.id ? 'Hide the detail' : 'Show where it disagrees'}</button>}
                </span>
                {open === j.id && j.latest && <Detail j={j} cal={j.latest} />}
              </div></li>
            ))}
          </ul>
        )}</Async>
      </Section>
      <NewJudge onCreated={() => (list.reload(), warnings.reload())} />
    </>
  )
}

/** The confusion table in plain words: what you said against what the judge said. */
function Detail({ j, cal }: { j: Judge; cal: Cal }) {
  const c = cal.confusion
  const cells: [keyof Confusion, string, string, boolean][] = [
    ['pass_pass', 'You said pass, the judge said pass', 'Agreement.', true],
    ['pass_fail', 'You said pass, the judge said fail', 'The judge is too strict. It would send good work back.', false],
    ['fail_pass', 'You said fail, the judge said pass', 'The judge is too lenient. This is the risky one: bad work would get through.', false],
    ['fail_fail', 'You said fail, the judge said fail', 'Agreement.', true],
  ]
  return (
    <div className="col" role="region" aria-label={`Where ${j.name} disagrees`}>
      <p className="op-note">The table counts every marked run once. Each row is what you decided, each column is what the judge decided. The two agreeing cells are the diagonal; the other two are mistakes the judge made.</p>
      <div className="jg-table" role="table" aria-label="What you said against what the judge said">
        <div role="row" className="jg-head"><span role="columnheader" /><span role="columnheader">Judge said pass</span><span role="columnheader">Judge said fail</span></div>
        <div role="row"><span role="rowheader" className="jg-rowh">You said pass</span><Cell c={cells[0]} n={c.pass_pass} /><Cell c={cells[1]} n={c.pass_fail} /></div>
        <div role="row"><span role="rowheader" className="jg-rowh">You said fail</span><Cell c={cells[2]} n={c.fail_pass} /><Cell c={cells[3]} n={c.fail_fail} /></div>
      </div>
      <p className="small muted">Agreement is the share on the diagonal: {num(c.pass_pass + c.fail_fail)} of {num(cal.samples)}. Kappa is {cal.kappa === null ? 'not available' : cal.kappa.toFixed(2)}: it corrects agreement for luck, 1 means perfect and 0 means no better than guessing.</p>
      {cal.disagreements.length > 0 ? (
        <div className="col" style={{ gap: 'var(--s1)' }}><b>Runs where it disagreed ({cal.disagreements.length})</b>
          <ul className="small" style={{ margin: 0, paddingLeft: 'var(--s4)' }}>{cal.disagreements.slice(0, 12).map((x) => <li key={x.runId} className="op-wrap"><a className="op-mono" href={`#/runs/${x.runId}`}>{short(x.runId)}</a>: you said {x.human}, the judge said {x.judge}{x.reason ? `, because "${x.reason}"` : ''}</li>)}</ul>
        </div>
      ) : <p className="small muted">It agreed with you on every marked run.</p>}
      <span className="small muted" title={exact(cal.createdAt)}>This is version {cal.version} of the judge's question, checked {ago(cal.createdAt)}.</span>
    </div>
  )
}

function Cell({ c, n }: { c: [string, string, string, boolean]; n: number }) {
  return <span role="cell" className="jg-cell" data-good={c[3]} data-zero={n === 0}><b className="op-num">{n}</b><span className="small">{c[1]}</span><span className="small muted">{c[2]}</span></span>
}

function NewJudge({ onCreated }: { onCreated: () => void }) {
  const [f, setF] = useState({ workflow: '', nodeId: '', name: '', model: '', prompt: 'Input:\n{{input}}\n\nOutput:\n{{output}}\n\nIs the output correct? Answer pass or fail with a short reason.' })
  const models = useGet<any[]>('/v1/models')
  const box = useGet<any>(f.workflow ? `/v1/workflows/${f.workflow}` : null)
  const { busy, act } = useAct(onCreated)
  const lack = !f.workflow ? 'Pick a workflow.' : !f.nodeId ? 'Pick the box it grades.' : !f.name.trim() ? 'Give the judge a name.' : !f.model ? 'Pick a model.' : !f.prompt.includes('{{output}}') ? 'The question must contain {{output}}.' : ''
  return (
    <Section id="new-judge" title="New judge" hint="It reads what one box was given and what it produced, and says pass or fail with a reason.">
      <div className="form-grid">
        <label className="field">Workflow<WorkflowSelect value={f.workflow} onChange={(v) => setF({ ...f, workflow: v, nodeId: '' })} /></label>
        <label className="field">Box it grades<select value={f.nodeId} onChange={(e) => setF({ ...f, nodeId: e.target.value })}><option value="">Pick a box</option>{Object.keys(box.data?.ir?.nodes ?? {}).map((n) => <option key={n}>{n}</option>)}</select></label>
        <label className="field">Name<input type="text" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Quantity read right" /></label>
        <label className="field">Model<select value={f.model} onChange={(e) => setF({ ...f, model: e.target.value })}><option value="">Pick a model</option>{(models.data ?? []).map((m) => <option key={m.name}>{m.name}</option>)}</select></label>
      </div>
      <label className="field">What the judge is asked. Keep {'{{input}}'} and {'{{output}}'} in it.<textarea className="mono" rows={5} value={f.prompt} onChange={(e) => setF({ ...f, prompt: e.target.value })} /></label>
      <div className="row"><button className="pri" disabled={!!lack || busy === 'new'} onClick={() => act('new', () => POST('/v1/judges', f), 'Judge created.')}>{busy === 'new' ? <Spinner /> : 'Create the judge'}</button><span className="small muted">{lack || 'Next, mark some runs as pass or fail and check the judge against them.'}</span></div>
    </Section>
  )
}
