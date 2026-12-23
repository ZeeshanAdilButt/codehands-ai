import { useState } from 'react'
import { POST, useGet } from '../api'
import { toast } from '../ui'
import { Async, Confirm, EmptyState, Section, Tag, ago, exact, learnedFrom, plural, short } from '../operate-ui'

interface Evidence { kind: 'correction' | 'label'; id: string; runId: string; at: string; summary: string }
interface Box { workflow: string; nodeId: string; corrections: number; fails: number; evidence: Evidence[] }

/** Corrections and runs marked wrong, per box, and the button that asks a model to turn them into a memory to approve. */
export function LearnFromCorrections() {
  // not polled: working this out reads the record of every run behind it
  const s = useGet<{ boxes: Box[]; unplaced: number }>('/v1/memory-suggestions')
  const [asking, setAsking] = useState<Box>()
  const [made, setMade] = useState<string>()
  const unplaced = s.data?.unplaced ?? 0
  return (
    <Section flush id="learn" title="Learn from these" hint="A model writes one short rule for the box that made the mistake. It is used only after you approve it.">
      {made && <div className="notice" role="status" style={{ margin: 'var(--s3) var(--s4) 0' }}>Suggested: "{made}" No prompt uses it yet. <a href="#/memory">Approve or reject it on the Memory screen</a>.</div>}
      <Async state={s} what="suggestions" rows={2}>{() => s.data!.boxes.length === 0 ? (
        <EmptyState title="Nothing new to learn from">Corrections made in the Review queue and runs marked wrong show here, under the box that produced them.</EmptyState>
      ) : (
        <ul className="op-cards" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
          {s.data!.boxes.map((b) => (
            <li key={`${b.workflow}/${b.nodeId}`}><div className="op-rowcard">
              <span className="top"><span className="row"><b>{b.nodeId}</b><span className="small muted">in {b.workflow}</span></span><Tag tone="w">{learnedFrom(b.corrections, b.fails)}</Tag></span>
              <details>
                <summary className="small">What people found</summary>
                <ul className="small" style={{ margin: 'var(--s2) 0 0', paddingLeft: 'var(--s4)' }}>
                  {b.evidence.map((e) => <li key={e.id} className="op-wrap">{e.summary} <a href={`#/runs/${e.runId}`}>Run {short(e.runId)}</a> <span className="muted" title={exact(e.at)}>{ago(e.at)}</span></li>)}
                </ul>
              </details>
              <span className="row"><button className="sm pri" onClick={() => setAsking(b)}>Suggest a memory</button></span>
            </div></li>
          ))}
        </ul>
      )}</Async>
      {unplaced > 0 && <p className="small muted" style={{ padding: '0 var(--s4)' }}>{plural(unplaced, 'correction or mark', 'corrections and marks')} could not be tied to a box with a prompt, so a memory would not help there.</p>}
      {asking && <Ask box={asking} onClose={() => setAsking(undefined)} onMade={(text) => { setAsking(undefined); setMade(text); s.reload() }} />}
    </Section>
  )
}

/** Which model writes the rule, what it is sent and what it costs, before anything is called. */
function Ask({ box, onClose, onMade }: { box: Box; onClose: () => void; onMade: (text: string) => void }) {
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
    <Confirm title="Suggest a memory?" confirm="Ask for it" busy={busy} disabled={!model} onConfirm={send} onCancel={onClose}>
      <p className="small">The model reads what the box <b>{box.nodeId}</b> was given and answered, and what people changed or wrote, for up to 8 of the newest of these. It writes one rule.</p>
      <label className="field">Model that writes the rule
        <select value={model} onChange={(e) => setModel(e.target.value)}>
          <option value="">Pick a model</option>
          {(models.data ?? []).filter((m) => m.enabled).map((m) => <option key={m.name} value={m.name}>{m.name}{m.name.startsWith('fake') ? ' (stand-in, free)' : ''}</option>)}
        </select>
      </label>
      {real && <div className="notice warn">{model} is a real model. The data of these runs is sent to it, and you pay what it costs.</div>}
      <p className="small muted">Nothing changes until you approve the rule on the Memory screen.</p>
    </Confirm>
  )
}
