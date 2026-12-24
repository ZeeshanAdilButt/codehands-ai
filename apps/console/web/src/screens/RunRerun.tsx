import { useEffect, useState } from 'react'
import { ApiError, POST, go, useGet } from '../api'
import { Notice, Spinner, confirmDialog, toast } from '../ui'
import { Confirm, ErrorState, Skeleton, TextDiff, plural, short, usd } from '../operate-ui'
import { answerName, onPlan } from '../RunWith'
import { ModelPolicyEditor, modelsUsedInSpec, type ModelSpecUI } from './ModelPolicyEditor'

interface Estimate { from: string; skipped: number; boxes: { nodeId: string; model: string | null; tokensIn: number; tokensOut: number; usd: number; beforeUsd: number }[]; estimateUsd: number; beforeUsd: number; real: boolean; runWith: string | null; note: string | null }

/**
 * Rerun from one box with another model, another prompt, or both. The boxes before it answer from the record, so nothing outside
 * is called or written; a model that is not a stand-in is really called. The cost is estimated first and the effect is spelled out
 * before anything starts.
 */
export function RerunBox({ runId, workflow, nodeId, label }: { runId: string; workflow: string; nodeId: string; label: string }) {
  const b = useGet<{ model: string | null; prompts: { key: string; version: number; text: string }[]; models: string[] }>(`/api/runs/${runId}/box/${nodeId}`)
  const [model, setModel] = useState<ModelSpecUI | undefined>(undefined)
  const [pickKey, setPickKey] = useState('')
  const [text, setText] = useState<string>()
  const [est, setEst] = useState<Estimate>()
  const [estErr, setEstErr] = useState<string>()
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    setEst(undefined)
    setEstErr(undefined)
    let alive = true
    POST<Estimate>(`/api/runs/${runId}/rerun-box/estimate`, { nodeId, ...(model ? { model } : {}) }).then((e) => alive && setEst(e), (e) => alive && setEstErr((e as Error).message))
    return () => { alive = false }
  }, [runId, nodeId, model])
  if (b.error && !b.data) return <ErrorState what="this box" error={b.error} retry={b.reload} />
  if (!b.data) return <Skeleton rows={4} />
  const d = b.data
  const key = pickKey || d.prompts[0]?.key || ''
  const used = d.prompts.find((p) => p.key === key)?.text ?? ''
  const changedPrompt = text !== undefined && text !== used
  const nothing = !model && !changedPrompt
  const modelNames = modelsUsedInSpec(model)
  // a stand-in is answered by what this deployment runs with
  const answers = modelNames.map((m) => (m.startsWith('fake') && est?.runWith) || m)
  const hasRealModel = answers.some((m) => !m.startsWith('fake') && !onPlan(m))
  const plan = answers.find(onPlan)
  const modelLabel = !model ? '' : typeof model === 'string' ? model : `${model.strategy} (${modelNames.join(', ')})`
  const go2 = async () => {
    setBusy(true)
    try {
      const r = await POST(`/api/runs/${runId}/rerun-box`, { nodeId, ...(model ? { model } : {}), ...(changedPrompt ? { promptKey: key, promptText: text } : {}) })
      toast(`The rerun finished as ${r.status}.`)
      go(`/runs/${r.runId}`)
    } catch (e) {
      toast((e as Error).message, true)
      setConfirming(false)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="col" aria-label="Rerun from this box">
      <p className="small muted">Play this run again from <b>{label}</b> with a change. Boxes before it answer from the record, so nothing outside is called and nothing is written. The result is a new run; this one stays as it is.</p>
      <ModelPolicyEditor value={model} models={d.models} onChange={setModel} allowKeepSame keepLabel={`Same as before${d.model ? ` (${d.model})` : ''}`} />
      {d.prompts.length > 0 ? (
        <>
          {[...new Set(d.prompts.map((p) => p.key))].length > 1 && <label className="field">Prompt<select value={key} onChange={(e) => { setPickKey(e.target.value); setText(undefined) }}>{[...new Set(d.prompts.map((p) => p.key))].map((k) => <option key={k}>{k}</option>)}</select></label>}
          <label className="field">Prompt text, as this run used it. Change it to try your own wording.<textarea className="mono" rows={8} value={text ?? used} onChange={(e) => setText(e.target.value)} /></label>
          {changedPrompt && <div className="col" style={{ gap: 'var(--s1)' }}><span className="small muted">Your change</span><TextDiff a={used} b={text ?? ''} /><button className="sm" style={{ alignSelf: 'flex-start' }} onClick={() => setText(undefined)}>Undo my change</button></div>}
        </>
      ) : <p className="small muted">This box does not use a prompt, so only the model can change.</p>}
      <div className="op-estimate" role="status" aria-live="polite">
        {estErr ? <span className="small">Could not estimate the cost: {estErr}</span> : !est ? <span className="small muted"><Spinner /> Working out the cost</span> : (
          <>
            <b>Estimated cost {usd(est.estimateUsd)}</b>
            <span className="small muted"> for {plural(est.boxes.length, 'box', 'boxes')} ({est.boxes.map((x) => x.nodeId).join(', ')}). The same boxes cost {usd(est.beforeUsd)} in this run.{est.skipped ? ` ${plural(est.skipped, 'box', 'boxes')} before it answer${est.skipped === 1 ? 's' : ''} from the record and cost nothing.` : ''}</span>
            {est.note && <span className="small muted"> {est.note}</span>}
          </>
        )}
      </div>
      {hasRealModel && <Notice tone="warn">{modelLabel} uses a real model. The rerun calls it and you pay what it costs.</Notice>}
      {!hasRealModel && plan && <Notice>{answerName(plan)} answers. It costs nothing extra and counts toward the limit of your plan.</Notice>}
      <div className="row"><button className="pri" disabled={nothing || busy} onClick={() => setConfirming(true)}>Rerun from {label}</button>{nothing && <span className="small muted">Pick another model or change the prompt first.</span>}</div>
      {confirming && (
        <Confirm title={`Rerun ${workflow} from ${label}?`} confirm="Start the rerun" busy={busy} onConfirm={go2} onCancel={() => setConfirming(false)}>
          <ul className="small" style={{ margin: 0, paddingLeft: 'var(--s4)' }}>
            <li>A new run is created. Run {short(runId)} is not changed.</li>
            <li>{est?.skipped ? `${plural(est.skipped, 'box', 'boxes')} before ${label} answer from the record.` : `${label} is the first box, so nothing is taken from the record.`} Nothing outside is called or written for them.</li>
            <li>{label}{est && est.boxes.length > 1 ? ` and the ${est.boxes.length - 1} after it` : ''} run again{modelLabel ? ` on ${modelLabel}` : ''}{changedPrompt ? ' with your prompt text' : ''}.</li>
            <li>{est ? <>Estimated cost {usd(est.estimateUsd)}.</> : 'The cost could not be estimated.'} {hasRealModel ? `${modelLabel} uses a real model: it is called and billed.` : plan ? `${answerName(plan)} answers, on your plan.` : 'A stand-in model costs nothing in real money.'}</li>
          </ul>
        </Confirm>
      )}
    </section>
  )
}

interface CaseCheck { name: string; status: 'pass' | 'fail' | 'not run'; detail: string }
/** Keeps what this box got and gave as a real test case of the box: its code must keep giving this answer, in every Build too. */
export function KeepBoxCase({ runId, n }: { runId: string; n: { nodeId: string; visit: number } }) {
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<{ added: boolean; name: string; file: string; checks: CaseCheck[] }>()
  const keep = async () => {
    setBusy(true)
    try {
      const save = (more: { keepHiddenValues?: boolean } = {}) => POST<{ added: boolean; name: string; file: string; checks: CaseCheck[] }>(`/api/runs/${runId}/boxes/${n.nodeId}/case`, { visit: n.visit, ...more })
      const r = await save().catch(async (e) => {
        if (!(e instanceof ApiError && e.body?.hiddenValues)) throw e
        const yes = await confirmDialog({ title: 'Write the hidden values into the project?', body: <p>{e.message}</p>, confirmLabel: 'Keep the real values', tone: 'danger' })
        return yes ? save({ keepHiddenValues: true }) : undefined
      })
      if (!r) return
      setDone(r)
      toast(r.added ? `Kept as the test case "${r.name}".` : `This input is already the test case "${r.name}".`)
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }
  const mine = done?.checks.find((c) => c.name.endsWith(`real case "${done.name}"`))
  return (
    <div className="row small" style={{ gap: 'var(--s2)', flexWrap: 'wrap' }}>
      {!done && <button type="button" onClick={() => void keep()} disabled={busy}>{busy ? <Spinner /> : 'Keep as a test case of this box'}</button>}
      {!done && <span className="muted">Its code, now and after every Build, must give this same answer for this input.</span>}
      {done && <span>Kept in <code>{done.file}</code>.{mine ? ` With the code as it is: ${mine.status === 'pass' ? 'gives the same answer.' : mine.status === 'fail' ? `differs. ${mine.detail}` : `not run. ${mine.detail}`}` : ''}</span>}
    </div>
  )
}
