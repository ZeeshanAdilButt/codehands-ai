import { useState } from 'react'
import { POST, useGet } from '../api'
import { Button, Dialog, Field, Input, Select } from '../ui'
import { Async, EmptyState, WorkflowSelect, ago, exact, num, plural, short, useAct, useStepNames } from '../operate-ui'
import { QualityHead } from './QualityHead'
import { useWorkflowNames } from '../workflow-names'

interface Confusion { pass_pass: number; pass_fail: number; fail_pass: number; fail_fail: number }
interface Cal { id: string; version: number; samples: number; agreement: number | null; kappa: number | null; confusion: Confusion; warning: boolean; disagreements: { runId: string; human: 'pass' | 'fail'; judge: 'pass' | 'fail'; reason: string | null }[]; createdAt: string }
interface Judge { id: string; workflow: string; nodeId: string; name: string; model: string; minAgreement: number; minSamples: number; currentVersion: number; active: boolean; latest: Cal | null }

export function Judges() {
  const { nameOf } = useWorkflowNames()
  const list = useGet<Judge[]>('/v1/judges')
  const { busy, act } = useAct(list.reload)
  const [open, setOpen] = useState<string>()
  const [adding, setAdding] = useState(false)
  const all = list.data ?? []
  const steps = useStepNames(all.map((j) => j.workflow))
  const off = all.filter((j) => j.latest?.warning)
  const unsure = all.filter((j) => !j.latest || (!j.latest.warning && j.latest.samples < j.minSamples)).length
  const says = !list.data ? undefined
    : !all.length ? 'A judge is a second model that says whether a step did its work well.'
    : off.length ? `${off.map((j) => j.name).join(' and ')} ${off.length === 1 ? 'disagrees' : 'disagree'} with you too often to be trusted.`
    : unsure ? `${plural(all.length, 'judge')}, ${unsure} not checked against enough of your marks.` : `${plural(all.length, 'judge')}, and you can trust ${all.length === 1 ? 'it' : 'them all'}.`
  return (
    <>
      <QualityHead tab="judges" says={says} actions={<Button variant="primary" onClick={() => setAdding(true)}>Add a judge</Button>} />
      <Async state={list} what="judges" rows={4}>{() => !all.length ? (
        <EmptyState title="No judges yet" action={<Button variant="primary" onClick={() => setAdding(true)}>Add a judge</Button>}>A judge grades one step of one workflow, for example "was the quantity read right?". Mark some runs as pass or fail yourself, and you see how far to trust it.</EmptyState>
      ) : (
        <ul className="ql" aria-label="Judges">
          {all.map((j) => {
            const c = j.latest?.agreement != null ? j.latest : undefined
            return (
              <li key={j.id}>
                <div className="ql-row">
                  <span className="ql-what">
                    <b>{j.name}</b>
                    <span className="small muted">Grades {steps(j.workflow, j.nodeId)} in {nameOf(j.workflow)}, with {j.model}</span>
                  </span>
                  <span className="ql-num" data-warn={!!c?.warning}>
                    {c ? <><b className="op-num">{Math.round(c.agreement! * 100)}% agreement</b><span className="small muted">on {plural(c.samples, 'marked run')}, needs {c.samples < j.minSamples ? `${j.minSamples} runs` : `${Math.round(j.minAgreement * 100)}%`}</span></>
                      : <><b>Not checked</b><span className="small muted">Needs {j.minSamples} runs you marked or answered</span></>}
                  </span>
                  <span className="row">
                    {j.latest && <Button size="sm" variant="quiet" aria-expanded={open === j.id} onClick={() => setOpen(open === j.id ? undefined : j.id)}>{open === j.id ? 'Hide the detail' : 'Show where it disagrees'}</Button>}
                    <Button size="sm" loading={busy === j.id} onClick={() => act(j.id, () => POST(`/v1/judges/${j.id}/calibrate`, {}), 'Checked against your marks.')} aria-label={`Check ${j.name} against my marks`}>{j.latest ? 'Check again' : 'Check it'}</Button>
                  </span>
                </div>
                {open === j.id && j.latest && <Detail j={j} cal={j.latest} />}
              </li>
            )
          })}
        </ul>
      )}</Async>
      {all.length > 0 && <p className="small muted">A check compares the judge with the runs you marked as pass or fail, and with what reviewers answered. Mark a run on its own page.</p>}
      {adding && <NewJudge onClose={() => setAdding(false)} onCreated={() => { setAdding(false); list.reload() }} />}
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
    <div className="ql-more" role="region" aria-label={`Where ${j.name} disagrees`}>
      <p className="op-note">Every run you marked is counted once: what you decided at the left, what the judge decided at the top.</p>
      <div className="jg-table" role="table" aria-label="What you said against what the judge said">
        <div role="row" className="jg-head"><span role="columnheader" /><span role="columnheader">Judge said pass</span><span role="columnheader">Judge said fail</span></div>
        <div role="row"><span role="rowheader" className="jg-rowh">You said pass</span><Cell c={cells[0]} n={c.pass_pass} /><Cell c={cells[1]} n={c.pass_fail} /></div>
        <div role="row"><span role="rowheader" className="jg-rowh">You said fail</span><Cell c={cells[2]} n={c.fail_pass} /><Cell c={cells[3]} n={c.fail_fail} /></div>
      </div>
      <p className="small muted">It agreed on {num(c.pass_pass + c.fail_fail)} of {num(cal.samples)}.{cal.kappa !== null && <> With luck taken out (kappa) that is {cal.kappa.toFixed(2)}, where 1 is perfect and 0 is guessing.</>}</p>
      {cal.disagreements.length > 0 ? (
        <div className="col" style={{ gap: 'var(--s1)' }}><b>Runs where it disagreed ({cal.disagreements.length})</b>
          <ul className="small" style={{ margin: 0, paddingLeft: 'var(--s4)' }}>{cal.disagreements.slice(0, 12).map((x) => <li key={x.runId} className="op-wrap"><a href={`#/runs/${x.runId}`}>Run {short(x.runId)}</a>: you said {x.human}, the judge said {x.judge}{x.reason ? `, because "${x.reason}"` : ''}</li>)}</ul>
        </div>
      ) : <p className="small muted">It agreed with you on every marked run.</p>}
      <span className="small muted" title={exact(cal.createdAt)}>Checked {ago(cal.createdAt)} with version {cal.version} of its question.</span>
    </div>
  )
}

function Cell({ c, n }: { c: [string, string, string, boolean]; n: number }) {
  return <span role="cell" className="jg-cell" data-good={c[3]} data-zero={n === 0}><b className="op-num">{n}</b><span className="small">{c[1]}</span><span className="small muted">{c[2]}</span></span>
}

function NewJudge({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [f, setF] = useState({ workflow: '', nodeId: '', name: '', model: '', prompt: 'Input:\n{{input}}\n\nOutput:\n{{output}}\n\nIs the output correct? Answer pass or fail with a short reason.' })
  const models = useGet<any[]>('/v1/models')
  const wf = useGet<any>(f.workflow ? `/v1/workflows/${f.workflow}` : null)
  const { busy, act } = useAct(onCreated)
  const ready = f.workflow && f.nodeId && f.name.trim() && f.model && f.prompt.includes('{{output}}')
  return (
    <Dialog as="form" size="lg" title="Add a judge" description="It reads what one step was given and what it made, and says pass or fail with a reason." busy={!!busy} onClose={onClose}
      onSubmit={() => { if (ready) void act('new', () => POST('/v1/judges', f), 'Judge added. Check it against runs you marked before you trust it.') }}
      footer={<><Button onClick={onClose} disabled={!!busy}>Cancel</Button><Button type="submit" variant="primary" loading={!!busy} disabled={!ready}>Add the judge</Button></>}>
      <div className="form-grid">
        <label className="field">Workflow<WorkflowSelect value={f.workflow} onChange={(v) => setF({ ...f, workflow: v, nodeId: '' })} /></label>
        <Field label="Step it grades"><Select disabled={!f.workflow} value={f.nodeId} onChange={(e) => setF({ ...f, nodeId: e.target.value })}><option value="">{f.workflow ? 'Pick a step' : 'Pick a workflow first'}</option>{Object.entries<any>(wf.data?.ir?.nodes ?? {}).map(([id, n]) => <option key={id} value={id}>{n?.label ?? id}</option>)}</Select></Field>
        <Field label="Name"><Input type="text" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Quantity read right" /></Field>
        <Field label="Model"><Select value={f.model} onChange={(e) => setF({ ...f, model: e.target.value })}><option value="">Pick a model</option>{(models.data ?? []).map((m) => <option key={m.name}>{m.name}</option>)}</Select></Field>
      </div>
      <label className="field">What the judge is asked<textarea className="mono" rows={9} value={f.prompt} onChange={(e) => setF({ ...f, prompt: e.target.value })} /></label>
      <p className={`small ${f.prompt.includes('{{output}}') ? 'muted' : 'cx-bad'}`}>{'{{input}}'} and {'{{output}}'} are filled in with the real data. {'{{output}}'} has to stay.</p>
    </Dialog>
  )
}
