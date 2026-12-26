import { useState } from 'react'
import { DEL, POST, PUT, useGet } from '../api'
import { InputForm, type Input as CaseInput } from '../InputForm'
import { labelOf } from '../readable-value'
import { Button, Dialog, ErrorBox, Field, Icon, IconButton, Input, Loading, Select, confirmDialog, toast } from '../ui'
import { ENDS, endOf, expectOf, type Check, type End } from './case-expect'

type Steps = Record<string, { label?: string }>
const stepName = (steps: Steps, id: string) => steps[id]?.label ?? labelOf(id)

/** What a test case expects, in words: how it ends, the steps in their order and the checked outputs. */
export function Expected({ expect: e, steps }: { expect: any; steps: Steps }) {
  if (e === undefined || e === null) return <div className="small muted">Nothing is checked yet.</div>
  const { end, words, path, checks } = endOf(e)
  return (
    <div className="small muted">
      {words && <div>{words}</div>}
      {end && <div>{ENDS[end]}</div>}
      {path.length > 0 && <div>Steps: {path.map((id) => stepName(steps, id)).join(', ')}</div>}
      {checks.length > 0 && <div>Checks: {checks.map((c) => { const [id, ...rest] = c.at.split('.'); return `${stepName(steps, id!)}: ${rest.join('.')} is ${c.value}` }).join('; ')}</div>}
    </div>
  )
}

interface Found { index: number; name: string; input: CaseInput; fixture?: string; expect: unknown; answered: boolean }

/** Adds a test case, or changes the one at `index`. */
export function CaseDialog({ folder, index, like, steps, email, onClose, onSaved }: { folder: string; /** Left out for a new case. */ index?: number; /** The case whose input a new one starts from. */ like?: number; steps: Steps; email: boolean; onClose: () => void; onSaved: () => void }) {
  const from = index ?? like
  const g = useGet<Found>(from === undefined ? null : `/api/clients/${folder}/cases/${from}`)
  const title = index === undefined ? 'Add a test case' : 'Edit the test case'
  if (from !== undefined && !g.data) return <Dialog title={title} onClose={onClose}>{g.error ? <ErrorBox error={g.error} onRetry={g.reload} /> : <Loading what="the test case" />}</Dialog>
  const found: Found = g.data ?? { index: 0, name: '', input: email ? { messageId: '<test-1@example.com>', from: 'customer@example.com', subject: '', body: '', attachments: [] } : {}, expect: null, answered: false }
  return <CaseForm title={title} folder={folder} index={index} found={index === undefined ? { ...found, name: '', expect: { status: 'finished' }, answered: false, fixture: undefined } : found} steps={steps} onClose={onClose} onSaved={onSaved} />
}

function CaseForm({ title, folder, index, found, steps, onClose, onSaved }: { title: string; folder: string; index?: number; found: Found; steps: Steps; onClose: () => void; onSaved: () => void }) {
  const [start] = useState(() => endOf(found.expect))
  const [name, setName] = useState(found.name)
  const [end, setEnd] = useState<End | ''>(start.end)
  const [words, setWords] = useState(start.words)
  const [path, setPath] = useState(start.path)
  const [checks, setChecks] = useState<Check[]>(start.checks)
  const [input, setInput] = useState<CaseInput>()
  const [bad, setBad] = useState<string[]>([])
  const [busy, setBusy] = useState<'save' | 'delete'>()
  const [error, setError] = useState('')
  const url = `/api/clients/${folder}/cases`
  const halfCheck = checks.some((c) => !!c.at.trim() !== !!c.value.trim())
  const blocked = !name.trim() ? 'Give the case a name.' : bad.length ? `Fix this first: ${bad.join(', ')}.` : halfCheck ? 'Each check needs a field and a value.' : undefined

  const act = async (what: 'save' | 'delete', f: () => Promise<unknown>, done: string) => {
    setBusy(what)
    setError('')
    try {
      await f()
      toast(done)
      onSaved()
    } catch (e) {
      setError((e as Error).message)
      setBusy(undefined)
    }
  }
  const save = () => {
    const expect = expectOf(found.expect, { end, words: words.trim(), path, checks })
    const b = { name: name.trim(), expect }
    void act('save', () => (index === undefined ? POST(url, { ...b, expect: expect ?? undefined, input: input ?? found.input, fresh: true }) : PUT(`${url}/${index}`, { ...b, was: found.name, ...(input ? { input } : {}) })), index === undefined ? 'Test case added.' : 'Test case saved.')
  }
  const remove = async () => {
    if (await confirmDialog({ title: `Delete "${found.name}"?`, body: 'The test case is taken out of tests/cases.yaml. The runs it made stay.', confirmLabel: 'Delete it', tone: 'danger' })) void act('delete', () => DEL(`${url}/${index}?was=${encodeURIComponent(found.name)}`), 'Test case deleted.')
  }
  const left = Object.keys(steps).filter((id) => !path.includes(id))
  return (
    <Dialog title={title} size="lg" onClose={onClose} busy={!!busy}
      footer={<>
        {index !== undefined && <Button variant="danger" loading={busy === 'delete'} disabled={!!busy} onClick={() => void remove()}>Delete</Button>}
        <span className="grow" />
        <Button onClick={onClose} disabled={!!busy}>Cancel</Button>
        <Button variant="primary" loading={busy === 'save'} disabled={!!busy || !!blocked} title={blocked} onClick={save}>Save</Button>
      </>}>
      <div className="col case-form">
        {error && <ErrorBox error={error} />}
        <Field label="Name"><Input type="text" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="Clean order email" /></Field>

        <section className="col">
          <h3>What goes in</h3>
          <InputForm value={found.input} onChange={setInput} onBad={setBad} fresh={!input} />
        </section>

        <section className="col">
          <h3>What should happen</h3>
          <Field label="How it ends"><Select value={end} onChange={(e) => setEnd(e.target.value as End | '')}><option value="">Not checked</option>{(Object.keys(ENDS) as End[]).map((k) => <option key={k} value={k}>{ENDS[k]}</option>)}</Select></Field>
          {found.answered && <p className="small muted">This case also holds the answer of the person who is asked. It stays as it is.</p>}
          <div className="field-label">Steps it goes through, in order <span className="muted">(optional)</span></div>
          {path.length > 0 && <ol className="case-path">{path.map((id, i) => <li key={i}><span>{stepName(steps, id)}</span><button type="button" aria-label={`Take out ${stepName(steps, id)}`} onClick={() => setPath(path.filter((_, j) => j !== i))}><Icon name="x" size={13} /></button></li>)}</ol>}
          {left.length > 0 && <Select aria-label="Add a step" value="" onChange={(e) => { if (e.target.value) setPath([...path, e.target.value]) }}><option value="">Add a step</option>{left.map((id) => <option key={id} value={id}>{stepName(steps, id)}</option>)}</Select>}
          <div className="field-label">Values to check <span className="muted">(optional)</span></div>
          {checks.map((c, i) => {
            const set = (x: Partial<Check>) => setChecks(checks.map((y, j) => (j === i ? { ...y, ...x } : y)))
            const dot = c.at.indexOf('.')
            const id = dot < 0 ? c.at : c.at.slice(0, dot)
            const field = dot < 0 ? '' : c.at.slice(dot + 1)
            return (
              <div key={i} className="case-check">
                <Select aria-label="Step" value={id} onChange={(e) => set({ at: `${e.target.value}.${field}` })}>{!steps[id] && <option value={id}>{id || 'Step'}</option>}{Object.keys(steps).map((k) => <option key={k} value={k}>{stepName(steps, k)}</option>)}</Select>
                <Input type="text" aria-label="Field" placeholder="Field, such as poNumber" value={field} onChange={(e) => set({ at: `${id}.${e.target.value}` })} />
                <span className="muted">is</span>
                <Input type="text" aria-label="Value" placeholder="Value" value={c.value} onChange={(e) => set({ value: e.target.value })} />
                <IconButton icon="x" size="sm" label="Take out this check" onClick={() => setChecks(checks.filter((_, j) => j !== i))} />
              </div>
            )
          })}
          <div><Button size="sm" icon="plus" onClick={() => setChecks([...checks, { at: `${path.at(-1) ?? Object.keys(steps)[0] ?? ''}.`, value: '' }])}>Add a check</Button></div>
          <Field label="In your own words" optional><Input type="text" value={words} onChange={(e) => setWords(e.target.value)} /></Field>
        </section>
        {blocked && name.trim() && <p className="small" style={{ color: 'var(--bad)' }}>{blocked}</p>}
      </div>
    </Dialog>
  )
}
