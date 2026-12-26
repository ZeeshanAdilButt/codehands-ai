import { useState } from 'react'
import { POST, useGet } from '../api'
import { Button, toast } from '../ui'
import { Async, Confirm, EmptyState, Section, ago, exact, learnedFrom, plural, useStepNames } from '../operate-ui'
import { useWorkflowNames } from '../workflow-names'

interface Evidence { kind: 'correction' | 'label'; id: string; runId: string; at: string; summary: string }
interface Box { workflow: string; nodeId: string; corrections: number; fails: number; evidence: Evidence[] }

/** The summary quotes values as JSON: line breaks read as spaces, and it ends like a sentence. */
const plain = (s: string) => { const t = s.replace(/(\\n|\s)+/g, ' ').trim(); return /[.!?)]$/.test(t) ? t : `${t},` }

/** Corrections and runs marked wrong, per step, and the button that asks a model to turn them into a memory to approve. */
export function LearnFromCorrections() {
  const { nameOf } = useWorkflowNames()
  // not polled: working this out reads the record of every run behind it
  const s = useGet<{ boxes: Box[]; unplaced: number }>('/v1/memory-suggestions')
  const [asking, setAsking] = useState<Box>()
  const [made, setMade] = useState<string>()
  const steps = useStepNames((s.data?.boxes ?? []).map((b) => b.workflow))
  const unplaced = s.data?.unplaced ?? 0
  return (
    <Section flush id="learn" title="Learn from these" hint="A model writes one short note for the step that made the mistake. It is used only after you approve it.">
      {made && <div className="notice" role="status">Suggested: "{made}" No prompt uses it yet. <a href="#/memory">Approve or reject it under Memory</a>.</div>}
      <Async state={s} what="suggestions" rows={2}>{() => s.data!.boxes.length === 0 ? (
        <EmptyState title="Nothing new to learn from">Corrections made in Review and runs marked wrong show here, under the step that produced them.</EmptyState>
      ) : (
        <ul className="ql">
          {s.data!.boxes.map((b) => (
            <li key={`${b.workflow}/${b.nodeId}`}>
              <div className="ql-row">
                <span className="ql-what">
                  <b>{steps(b.workflow, b.nodeId)}</b>
                  <span className="small muted">{nameOf(b.workflow)}, {learnedFrom(b.corrections, b.fails)}</span>
                  {b.evidence.slice(0, 3).map((e) => <span key={e.id} className="small">{plain(e.summary)} <a href={`#/runs/${e.runId}`} title={exact(e.at)} aria-label={`The run of ${ago(e.at)}`}>{ago(e.at)}</a></span>)}
                  {b.evidence.length > 3 && <details className="small"><summary>{plural(b.evidence.length - 3, 'more')}</summary>{b.evidence.slice(3).map((e) => <p key={e.id}>{plain(e.summary)} <a href={`#/runs/${e.runId}`} title={exact(e.at)}>{ago(e.at)}</a></p>)}</details>}
                </span>
                <Button size="sm" onClick={() => setAsking(b)}>Suggest a note</Button>
              </div>
            </li>
          ))}
        </ul>
      )}</Async>
      {unplaced > 0 && <p className="small muted">{plural(unplaced, 'correction or mark', 'corrections and marks')} came from steps without a prompt, so a note would not help there.</p>}
      {asking && <Ask box={asking} name={steps(asking.workflow, asking.nodeId)} onClose={() => setAsking(undefined)} onMade={(text) => { setAsking(undefined); setMade(text); s.reload() }} />}
    </Section>
  )
}

/** Which model writes the note, what it is sent and what it costs, before anything is called. */
function Ask({ box, name, onClose, onMade }: { box: Box; name: string; onClose: () => void; onMade: (text: string) => void }) {
  const models = useGet<{ name: string; enabled: boolean }[]>('/v1/models')
  const [model, setModel] = useState('')
  const [busy, setBusy] = useState(false)
  const real = !!model && !model.startsWith('fake')
  const send = async () => {
    setBusy(true)
    try {
      const r = await POST('/v1/memory-suggestions', { workflow: box.workflow, nodeId: box.nodeId, model })
      toast('Suggested. It waits for approval on the Memory screen.')
      onMade(r.text)
    } catch (e) {
      toast((e as Error).message, true)
      setBusy(false)
    }
  }
  return (
    <Confirm title="Suggest a note?" confirm="Ask for it" busy={busy} disabled={!model} onConfirm={send} onCancel={onClose}>
      <p className="small">The model reads what the step <b>{name}</b> was given and answered, and what people changed or wrote, for up to 8 of the newest of these. It writes one note.</p>
      <label className="field">Model that writes the note
        <select value={model} onChange={(e) => setModel(e.target.value)}>
          <option value="">Pick a model</option>
          {(models.data ?? []).filter((m) => m.enabled).map((m) => <option key={m.name} value={m.name}>{m.name}{m.name.startsWith('fake') ? ' (stand-in, free)' : ''}</option>)}
        </select>
      </label>
      {real && <div className="notice warn">{model} is a real model. The data of these runs is sent to it, and you pay what it costs.</div>}
      <p className="small muted">Nothing changes until you approve the note under Memory.</p>
    </Confirm>
  )
}
