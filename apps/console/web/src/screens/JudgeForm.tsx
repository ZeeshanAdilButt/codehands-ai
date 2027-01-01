import { useEffect, useMemo, useState } from 'react'
import { POST, useGet } from '../api'
import { Button, Dialog, Field, IconButton, Input, Select, Textarea } from '../ui'
import { WorkflowSelect, useAct } from '../operate-ui'
import { longestText, placesIn, type Question, type Version } from '../judge-words'
import { READY_LISTS, emptyForm, formOf, nextId, problemsOf, versionBody, type Form } from '../judge-lists'
import { useJudgeRuns, useStepBox, type Judge } from './JudgeBits'
import '../judges.css'

/** Writing a judge: a new one from a ready checklist, or a new version of one. No code and no ids on screen. */

const VOTES = [1, 2, 3, 4, 5]
const EXAMPLES = [0, 2, 4, 6, 8, 10]

export function NewJudge({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const [f, setF] = useState<Form>()
  const [at, setAt] = useState({ workflow: '', nodeId: '', name: '' })
  const [agree, setAgree] = useState(80)
  const [tried, setTried] = useState(false)
  const wf = useGet<{ ir?: { nodes?: Record<string, { label?: string; use?: string; config?: { model?: string } }> } }>(at.workflow ? `/v1/workflows/${encodeURIComponent(at.workflow)}` : null)
  const nodes = wf.data?.ir?.nodes ?? {}
  const { busy, act } = useAct()
  // a step that uses a model is nearly always the one that wrote the text
  useEffect(() => {
    const first = Object.entries(nodes).filter(([, n]) => n.config?.model || n.use?.startsWith('agents/')).at(-1)?.[0]
    if (at.workflow && !at.nodeId && first) setAt((x) => ({ ...x, nodeId: first }))
  }, [wf.data])

  if (!f) {
    const start = (form: Form, name = '') => { setF(form); setAt((x) => ({ ...x, name })) }
    return (
      <Dialog size="lg" title="Add a judge" description="A judge is a model that reads what a step wrote and answers your questions about it. What should it check?" onClose={onClose}>
        <div className="jd-lists">
          {READY_LISTS.map((l) => <button key={l.id} type="button" className="pick" onClick={() => start(emptyForm(l), l.name)}><b>{l.name}</b><span className="small muted">{l.about}</span></button>)}
          <button type="button" className="pick" onClick={() => start(emptyForm())}><b>An empty list</b><span className="small muted">Write every question yourself</span></button>
          <button type="button" className="pick" onClick={() => start({ ...emptyForm(), kind: 'plain' })}><b>One question</b><span className="small muted">Your own prompt, good or bad with a reason</span></button>
        </div>
      </Dialog>
    )
  }
  const missing = { ...problemsOf(f), ...(!at.workflow ? { workflow: 'Pick the workflow.' } : {}), ...(!at.nodeId ? { nodeId: 'Pick the step that wrote the text.' } : {}), ...(!at.name.trim() ? { name: 'Give it a name.' } : {}) }
  const wrong = tried ? missing : {}
  const send = () => {
    setTried(true)
    if (Object.keys(missing).length) return
    let id = ''
    void act('new', async () => { id = (await POST<{ id: string }>('/v1/judges', { ...at, name: at.name.trim(), minAgreement: agree / 100, ...versionBody(f) })).id }, 'Judge added. Try it on a run.').then((ok) => ok && onCreated(id))
  }
  return (
    <Dialog as="form" size="lg" title="Add a judge" busy={!!busy} onClose={onClose} onSubmit={send}
      footer={<><Button onClick={() => { setF(undefined); setTried(false) }} disabled={!!busy}>Back</Button><Button type="submit" variant="primary" loading={!!busy}>Add the judge</Button></>}>
      <div className="form-grid">
        <label className="field">Workflow<WorkflowSelect value={at.workflow} onChange={(workflow) => { setAt({ ...at, workflow, nodeId: '' }); setF({ ...f, text: 'output', about: 'input' }) }} />{wrong.workflow && <span className="field-error">{wrong.workflow}</span>}</label>
        <Field label="Step that wrote it" error={wrong.nodeId}><Select disabled={!at.workflow} value={at.nodeId} onChange={(e) => { setAt({ ...at, nodeId: e.target.value }); setF({ ...f, text: 'output', about: 'input' }) }}>
          <option value="">{at.workflow ? 'Pick a step' : 'Pick a workflow first'}</option>
          {Object.entries(nodes).map(([id, n]) => <option key={id} value={id}>{n?.label ?? id}</option>)}
        </Select></Field>
        <Field label="Name" error={wrong.name}><Input type="text" value={at.name} onChange={(e) => setAt({ ...at, name: e.target.value })} placeholder="Reply is right and friendly" /></Field>
        <ModelField f={f} setF={setF} error={wrong.model} />
      </div>
      <Parts key={`${at.workflow}/${at.nodeId}`} f={f} setF={setF} at={at} wrong={wrong} taken={[]} pickText>
        <Field label="Agreement with people it needs, in %" help="Below this, the console warns you."><Input type="number" min={50} max={100} value={agree} onChange={(e) => setAgree(Math.min(100, Math.max(0, Number(e.target.value))))} /></Field>
      </Parts>
    </Dialog>
  )
}

/** Saves a draft: the version in use stays as it is until a person uses the new one. */
export function EditJudge({ j, from, onClose, onSaved }: { j: Judge; from: Version; onClose: () => void; onSaved: (version: number) => void }) {
  const [f, setF] = useState<Form>(() => formOf(from))
  const [tried, setTried] = useState(false)
  const { busy, act } = useAct()
  const missing = problemsOf(f)
  const wrong = tried ? missing : {}
  const send = () => {
    setTried(true)
    if (Object.keys(missing).length) return
    let version = 0
    void act('save', async () => { version = (await POST<{ version: number }>(`/v1/judges/${j.id}/versions`, { ...versionBody(f, from), draft: true })).version }, () => `Saved as version ${version}, a draft.`).then((ok) => ok && onSaved(version))
  }
  return (
    <Dialog as="form" size="lg" title={f.kind === 'plain' ? 'Change the prompt' : 'Change the questions'} busy={!!busy} onClose={onClose} onSubmit={send}
      description={`You start from version ${from.version}. It is saved as a new draft, and the judge stays as it is until you use the draft.`}
      footer={<><Button onClick={onClose} disabled={!!busy}>Cancel</Button><Button type="submit" variant="primary" loading={!!busy}>Save a draft</Button></>}>
      <Parts f={f} setF={setF} at={j} wrong={wrong} taken={j.versions.flatMap((v) => v.checks.map((c) => c.id))}><ModelField f={f} setF={setF} error={wrong.model} /></Parts>
    </Dialog>
  )
}

function ModelField({ f, setF, error }: { f: Form; setF: (f: Form) => void; error?: string }) {
  const models = (useGet<{ name: string }[]>('/v1/models').data ?? []).map((m) => m.name)
  return (
    <Field label="Model that judges" error={error}><Select value={f.model} onChange={(e) => setF({ ...f, model: e.target.value })}>
      <option value="">Pick a model</option>
      {[...new Set([...models, ...(f.model ? [f.model] : [])])].map((m) => <option key={m}>{m}</option>)}
    </Select></Field>
  )
}

/** The questions or the prompt, which text is read, and behind one line what hardly anybody has to change. */
function Parts({ f, setF, at, wrong, taken, pickText, children }: { f: Form; setF: (f: Form) => void; at: { workflow: string; nodeId: string }; wrong: { checks?: string; prompt?: string }; taken: string[]; pickText?: boolean; children?: React.ReactNode }) {
  const list = useJudgeRuns(at.workflow && at.nodeId ? at : undefined)
  const box = useStepBox(list.runs?.[0]?.id ?? '', at.nodeId).data?.box
  const places = useMemo(() => (box ? { text: placesIn(box.output, 'output'), about: placesIn(box.input, 'input') } : undefined), [box])
  const [chosen, setChosen] = useState(!pickText)
  useEffect(() => { if (box && !chosen) { setChosen(true); setF({ ...f, text: longestText(box.output) }) } }, [box])
  const set = (i: number, c: Partial<Question>) => setF({ ...f, checks: f.checks.map((x, n) => (n === i ? { ...x, ...c } : x)) })
  const add = () => setF({ ...f, checks: [...f.checks, { id: nextId([...taken, ...f.checks.map((c) => c.id)]), question: '', must: true }] })
  const options = (all: { place: string; label: string }[] | undefined, now: string) => [...(all ?? []), ...(all?.some((p) => p.place === now) ? [] : [{ place: now, label: now }])]
  const sample = places?.text.find((p) => p.place === f.text)?.sample
  const more = (
    <details>
      <summary className="small">More settings</summary>
      <div className="form-grid" style={{ marginTop: 'var(--s3)' }}>
        {f.kind === 'checklist' && (
          <>
            <Field label="Shown beside the text"><Select value={f.about ?? ''} onChange={(e) => setF({ ...f, about: e.target.value || null })}>
              {options(places?.about ?? [{ place: 'input', label: 'All that came in' }], f.about ?? 'input').map((p) => <option key={p.place} value={p.place}>{p.label}</option>)}
              <option value="">Nothing</option>
            </Select></Field>
            <Field label="Read it as" optional><Input type="text" value={f.as} onChange={(e) => setF({ ...f, as: e.target.value })} placeholder="a customer who is new to this" /></Field>
          </>
        )}
        <Field label="Times to ask" help="More than once shows when it is unsure, and costs more."><Select value={f.votes} onChange={(e) => setF({ ...f, votes: Number(e.target.value) })}>{VOTES.map((n) => <option key={n} value={n}>{n === 1 ? 'Once' : `${n} times`}</option>)}</Select></Field>
        <Field label="Marked runs to show as examples" help="Half good, half bad. They are not used to check the judge."><Select value={f.examples} onChange={(e) => setF({ ...f, examples: Number(e.target.value) })}>{EXAMPLES.map((n) => <option key={n} value={n}>{n || 'None'}</option>)}</Select></Field>
        {children}
      </div>
    </details>
  )
  if (f.kind === 'plain') {
    return (
      <>
        <Field label="What the judge is asked" error={wrong.prompt} help="{{input}} and {{output}} are filled in with the data of the run."><Textarea className="mono" rows={9} value={f.prompt} onChange={(e) => setF({ ...f, prompt: e.target.value })} /></Field>
        {more}
      </>
    )
  }
  return (
    <>
      {at.nodeId && (
        <div className="col" style={{ gap: 'var(--s1)' }}>
          <Field label="Text it reads"><Select value={f.text} onChange={(e) => { setChosen(true); setF({ ...f, text: e.target.value }) }}>{options(places?.text ?? [{ place: 'output', label: 'All of it' }], f.text).map((p) => <option key={p.place} value={p.place}>{p.label}</option>)}</Select></Field>
          {sample ? <p className="jd-sample">{sample}</p> : list.runs && !list.runs.length && <p className="jd-sample">Once this step has run, you can pick one part of what it wrote.</p>}
        </div>
      )}
      <fieldset className="jd-section" style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="field-label">Questions</legend>
        <p className="small muted">Ask each one so that yes is the good answer. A no to a question that must be met makes the text bad. A no to any other one is only a warning.</p>
        <ul className="jd-edit">
          {f.checks.map((c, i) => (
            <li key={c.id}>
              <Textarea rows={1} value={c.question} onChange={(e) => set(i, { question: e.target.value })} aria-label={`Question ${i + 1}`} placeholder="Does it ...?" autoFocus={!c.question && i > 0} />
              <label className="check-row"><input type="checkbox" checked={c.must} onChange={(e) => set(i, { must: e.target.checked })} aria-label={`Question ${i + 1} must be met`} />Must be met</label>
              <IconButton icon="trash" size="sm" label={`Remove question ${i + 1}`} onClick={() => setF({ ...f, checks: f.checks.filter((_, n) => n !== i) })} />
            </li>
          ))}
        </ul>
        {wrong.checks && <span className="field-error" role="alert">{wrong.checks}</span>}
        <div className="row"><Button size="sm" icon="plus" onClick={add}>Add a question</Button></div>
      </fieldset>
      {more}
    </>
  )
}
