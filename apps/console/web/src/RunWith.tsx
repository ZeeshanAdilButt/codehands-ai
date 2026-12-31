import { useState } from 'react'
import { PUT, useGet } from './api'
import { browserShell } from './browser-shell'
import { Button, Fact, Field, LinkButton, Loading, Notice, Select, confirmDialog, toast } from './ui'
import { useWorkflowNames } from './workflow-names'

interface Program { model: string; label: string; found: boolean; ready: boolean; paidByKey?: boolean; say?: string }
interface RunWithView { model: string | null; chosen: boolean; programs: Program[]; models: string[]; local: string[]; live: { workflow: string; model: string | null }[] }

const LOCAL: Record<string, string> = { 'local/claude-code': 'Claude Code on this computer', 'local/codex': 'Codex on this computer' }
/** Who a model is, in the words of the settings. */
export const answerName = (model: string) => LOCAL[model] ?? (model.startsWith('fake') ? 'Practice answers' : model)
export const onPlan = (model: string) => model in LOCAL
/** A model in a list to pick from. The stand-ins say that they are for practice, and which of them it is. */
export const modelLabel = (model: string) => LOCAL[model] ?? (model.startsWith('fake-') ? `Practice answers, ${model.slice(5)}` : model)
/** The programs of this computer that a step can name. Asks nothing of them. */
export const useLocalModels = () => useGet<RunWithView>('/api/ai/run-with?offer=1').data?.local ?? []

/** Saves the choice. `live` also moves the workflows that are live now. */
async function choose(model: string | null, live = false): Promise<boolean> {
  try {
    const r = await PUT<{ moved: unknown[]; failed: { workflow: string; error: string }[] }>('/api/ai/run-with', { model, live })
    if (r.failed.length) toast(`Saved, but ${r.failed.map((f) => f.workflow).join(', ')} could not be changed: ${r.failed[0]!.error}`, true)
    else toast(`Workflows now run with ${model ? answerName(model) : 'practice answers'}.`)
    return true
  } catch (e) {
    toast((e as Error).message, true)
    return false
  }
}

/** "Run workflows with" in AI settings. */
export function RunWithCard({ atOnce, save }: { atOnce?: number; save: (patch: Record<string, unknown>) => Promise<boolean> }) {
  const { nameOf } = useWorkflowNames()
  const [fresh, setFresh] = useState(0)
  const v = useGet<RunWithView>(`/api/ai/run-with${fresh ? `?fresh=1&n=${fresh}` : ''}`)
  const [busy, setBusy] = useState(false)
  const d = v.data
  const set = async (model: string | null, live?: boolean) => {
    setBusy(true)
    if (await choose(model, live)) v.reload()
    setBusy(false)
  }
  const other = d?.live.filter((x) => x.model !== d.model) ?? []
  const now = d?.model ? answerName(d.model) : 'practice answers'
  const moveLive = async () => {
    if (await confirmDialog({ title: `Run what is live with ${now}?`, body: <p>{other.map((x) => nameOf(x.workflow)).join(', ')}. New runs use it from now on. Roll back on the Deployments screen undoes it.</p>, confirmLabel: 'Change' })) await set(d!.model, true)
  }
  const api = d?.model && !onPlan(d.model) ? d.model : undefined
  const row = (key: string, checked: boolean, label: string, note: string | undefined, pick: () => void, disabled = false) => (
    <label key={key} className="check-row">
      <input type="radio" name="run-with" checked={checked} disabled={busy || disabled} onChange={pick} />
      <span className="col" style={{ gap: 2 }}><b>{label}</b>{note && <span className="muted">{note}</span>}</span>
    </label>
  )
  return (
    <Fact title="Run workflows with" hint="Answers every step that does not name a model of its own." actions={d && d.programs.some((p) => !p.ready) ? <Button size="sm" onClick={() => setFresh(fresh + 1)}>Check again</Button> : undefined}>
      {!d ? v.error ? <Notice tone="bad">{v.error}</Notice> : <Loading what="the choices" /> : (
        <>
          <div className="col" role="radiogroup" aria-label="Run workflows with">
            {d.programs.map((p) => row(p.model, d.model === p.model, p.label, !p.ready ? p.say : p.paidByKey ? 'Uses the API key you allowed below. You pay per use.' : 'Uses the plan you already have. No API key.', () => void set(p.model), !p.ready))}
            {row('api', !!api, 'Another model', d.models.length ? 'The provider sets the price. A free model costs nothing.' : browserShell() ? 'Save a key above and switch the model on under Models first.' : 'Save a key or pick a free model below and switch the model on under Models first.', () => void set(d.models[0]!), !d.models.length)}
            {api && <Field label="Model"><Select value={api} disabled={busy} onChange={(e) => void set(e.target.value)}>{[...new Set([api, ...d.models])].map((m) => <option key={m}>{m}</option>)}</Select></Field>}
            {row('practice', !d.model, 'Practice answers', 'Free and made up, for trying things out.', () => void set(null))}
          </div>
          {other.length > 0 && <div className="row"><span className="small">Live workflows keep what they were published with: {other.map((x) => `${nameOf(x.workflow)} (${x.model ? answerName(x.model) : 'practice answers'})`).join(', ')}.</span><Button size="sm" disabled={busy} onClick={() => void moveLive()}>{other.length === 1 ? 'Change it too' : 'Change them too'}</Button></div>}
          {d.programs.length > 0 && (
            <Field label="Steps at the same time" help="For Claude Code and Codex. The others wait in line.">
              <Select style={{ width: 'auto' }} value={String(atOnce)} onChange={(e) => void save({ localAtOnce: Number(e.target.value) })}>{[1, 2, 3, 4, 6, 8].map((n) => <option key={n}>{n}</option>)}</Select>
            </Field>
          )}
        </>
      )}
    </Fact>
  )
}

/** On Home until a choice is made: use the Claude Code or Codex that is already here, in one click. */
export function RunWithOffer() {
  const { nameOf } = useWorkflowNames()
  const v = useGet<RunWithView>('/api/ai/run-with?offer=1')
  const [busy, setBusy] = useState(false)
  const d = v.data
  if (!d || d.chosen || !d.programs.length) return null
  const set = async (model: string | null) => {
    setBusy(true)
    if (await choose(model, model !== null)) v.reload()
    setBusy(false)
  }
  const ready = d.programs.filter((p) => p.ready && !p.paidByKey)
  const no = <Button size="sm" variant="quiet" disabled={busy} onClick={() => void set(null)}>Keep practice answers</Button>
  if (!ready.length) {
    const p = d.programs.find((x) => x.found && !x.ready) ?? d.programs.find((x) => !x.ready)
    if (!p) return null
    return (
      <Notice action={<span className="row"><LinkButton size="sm" href="#/settings">Set up {p.label.replace(' on this computer', '')}</LinkButton>{no}</span>}>
        <b>Workflows give practice answers now.</b> They are free and made up, so you can try everything. For real answers, use your own Claude or Codex plan.
      </Notice>
    )
  }
  return (
    <Notice tone="good" action={<span className="row">{ready.map((p) => <Button key={p.model} size="sm" disabled={busy} onClick={() => void set(p.model)}>Use {p.label.replace(' on this computer', '')}</Button>)}{no}</span>}>
      <b>Run your workflows with {ready.map((p) => p.label.replace(' on this computer', '')).join(' or ')} on this computer.</b> It uses the plan you already have, without an API key.{d.live.length > 0 && ` This also changes what is live now: ${d.live.map((x) => nameOf(x.workflow)).join(', ')}.`}
    </Notice>
  )
}
