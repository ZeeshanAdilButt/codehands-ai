import { useState } from 'react'
import { getTenant, useGet } from './api'
import { useAi } from './AskWith'
import { Button, Dialog, Field, Input, Loading, Notice, Select, usePersisted } from './ui'

const names = { understand: 'Understand', plan: 'Plan', analyze: 'Analyze', implement: 'Implement', review: 'Review' }
type Phase = keyof typeof names
export type InterviewPhase = 'understand' | 'plan' | 'analyze'
const phases = Object.keys(names) as Phase[]
const calls = (count: number) => count + (count === 1 ? ' call' : ' calls')
const help: Record<Phase, string> = {
  understand: 'First message and clarifying questions',
  plan: 'Design steps and acceptance criteria',
  analyze: 'Find gaps and fix compiler issues',
  implement: 'Build code, generate cases and repair failed checks',
  review: 'Optional second opinion on a proposed diff',
}
interface Route { provider: string; model?: string; input?: string; output?: string }
type Routes = Partial<Record<Phase, Route>>
interface Totals {
  phase: Phase; provider: string; model: string; calls: number; failed: number
  tokensIn: number; tokensOut: number; missingTokens: number
  reportedUsd: number; estimatedUsd: number; estimatedCalls: number; unknownCalls: number
}

export function usePhaseModels() {
  const [routes, save] = usePersisted<Routes>('codehands-phase-models:' + getTenant(), {})
  const pick = (phase: Phase, fallback: string | null) => {
    const r = routes[phase]
    if (!r?.provider) return { provider: fallback }
    return {
      provider: r.provider, model: r.model?.trim() || undefined,
      rates: r.input && r.output ? { input: Number(r.input), output: Number(r.output) } : undefined,
    }
  }
  return { routes, save, pick }
}
type Choices = ReturnType<typeof usePhaseModels>

export function PhaseModels({ choices, phase, client, short }: { choices: Choices; phase: Phase; client?: string; /** Only the button, unless this phase has a model of its own. */ short?: boolean }) {
  const [open, setOpen] = useState(false)
  const route = choices.routes[phase]
  return <>
    <div className="row">
      <Button size="sm" className="ai-action" icon="settings" onClick={() => setOpen(true)}>Phase models &amp; cost</Button>
      {(!short || route?.provider) && <span className="small muted">{names[phase]} · {route?.provider ? `${route.provider} / ${route.model || 'configured model'}` : 'Ask with'}</span>}
    </div>
    {open && <PhaseDialog choices={choices} client={client} close={() => setOpen(false)} />}
  </>
}

function PhaseDialog({ choices, client, close }: { choices: Choices; client?: string; close: () => void }) {
  const ai = useAi()
  const [draft, setDraft] = useState<Routes>(choices.routes)
  const update = (phase: Phase, route: Route) => setDraft({ ...draft, [phase]: route })
  const usage = useGet<Totals[]>(client ? '/api/ai/phase-usage/' + encodeURIComponent(client) : null)
  const invalid = Object.values(draft).some(r => r?.provider && (
    (r.model && !/^(?!sk-)[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(r.model.trim())) ||
    !!r.input !== !!r.output || [r.input, r.output].some(v => v && (!Number.isFinite(Number(v)) || Number(v) < 0 || Number(v) > 1_000_000))
  ))
  return <Dialog title="Phase models and cost" size="lg" onClose={close}
    description="Choices stay in this browser for this workspace. Leave a phase on Ask with to use your normal choice. Saving makes no AI calls."
    footer={<><Button onClick={close}>Cancel</Button><Button variant="primary" disabled={invalid} onClick={() => { choices.save(draft); close() }}>Save choices</Button></>}>
    <p className="small muted">Pick a connected provider. Leave the model ID empty for its configured model. Optional input and output prices are USD per million tokens, used only to estimate future calls without a reported cost.</p>
    {phases.map(phase => {
      const r = draft[phase] ?? { provider: '' }
      return <fieldset key={phase} className="col" style={{ border: '1px solid var(--line)', borderRadius: 'var(--r1)', minWidth: 0 }}>
        <legend><b>{names[phase]}</b></legend>
        <span className="small muted">{help[phase]}</span>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%, 130px),1fr))', gap: 'var(--s2)' }}>
          <Field label="Provider"><Select value={r.provider} onChange={e => update(phase, { provider: e.target.value })}>
            <option value="">Ask with</option>
            {ai.data?.providers.map(p => <option key={p.id} value={p.id} disabled={!p.ready}>{p.label}{p.ready ? '' : ' (unavailable)'}</option>)}
          </Select></Field>
          {r.provider && <>
            <Field label="Model ID"><Input value={r.model ?? ''} disabled={r.provider === 'scripted'} placeholder="Configured model" onChange={e => update(phase, { ...r, model: e.target.value })} /></Field>
            {(['input', 'output'] as const).map(k => <Field key={k} label={k === 'input' ? 'Input $ / 1M' : 'Output $ / 1M'}>
              <Input type="number" min={0} step="any" value={r[k] ?? ''} placeholder="Optional" onChange={e => update(phase, { ...r, [k]: e.target.value })} />
            </Field>)}
          </>}
        </div>
      </fieldset>
    })}
    {invalid && <Notice tone="bad">Check model IDs and enter both nonnegative prices or leave both blank.</Notice>}
    {client && <>
      <h3>Usage for this workflow</h3>
      <p className="small muted">Includes retries. Provider figures can be estimates for subscriptions. Missing prices are unknown. Costs exclude any calls made outside the builder.</p>
      {usage.error ? <Notice tone="warn">Could not load usage.</Notice> : !usage.data ? <Loading what="usage" /> : !usage.data.length ? <p>No calls recorded yet.</p> :
        phases.flatMap(phase => usage.data!.filter(row => row.phase === phase).map(row => (
          <div className="col" style={{ overflowWrap: 'anywhere' }} key={JSON.stringify([phase, row.provider, row.model])}>
            <b>{names[phase]} · {row.provider} / {row.model}</b>
            <span>{calls(row.calls)} · {row.failed} failed · {row.missingTokens === row.calls && !row.tokensIn && !row.tokensOut
              ? 'Token counts unavailable'
              : `${row.tokensIn} input / ${row.tokensOut} output tokens${row.missingTokens ? ' (incomplete counts)' : ''}`}</span>
            <span>{[
              row.calls > row.estimatedCalls + row.unknownCalls && '$' + row.reportedUsd.toFixed(6) + ' reported',
              row.estimatedCalls > 0 && '$' + row.estimatedUsd.toFixed(6) + ' estimated',
              row.unknownCalls > 0 && 'Unknown cost for ' + calls(row.unknownCalls),
            ].filter(Boolean).join(' · ')}</span>
          </div>
        )))}
    </>}
  </Dialog>
}
