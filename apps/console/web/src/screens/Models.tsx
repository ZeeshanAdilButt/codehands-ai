import { useState } from 'react'
import { PUT, useGet } from '../api'
import { DataTable, PageHead, Spinner, type Column } from '../ui'
import { Async, EmptyState, Section, Tag, num, useAct, usd } from '../operate-ui'

const ALL_CAPS = ['json', 'vision', 'tools', 'long_context'] as const
type Cap = (typeof ALL_CAPS)[number]
interface Model { name: string; provider: string; inputPerMTok: number; outputPerMTok: number; enabled: boolean; fallback?: string | null; capabilities?: Cap[]; contextWindow?: number | null }
const standIn = (m: Model) => m.provider === 'fake'

export function Models() {
  const m = useGet<Model[]>('/v1/models')
  const use = useGet<{ perModel: { model: string; calls: number; costUsd: number }[] }>(`/v1/cost/dashboard?from=${encodeURIComponent(new Date(Math.floor((Date.now() - 30 * 86400e3) / 3600e3) * 3600e3).toISOString())}`)
  const { busy, act } = useAct(m.reload)
  const used = (n: string) => use.data?.perModel.find((x) => x.model === n)
  const cols: Column<Model>[] = [
    { key: 'name', header: 'Model', primary: true, sort: (x) => x.name, cell: (x) => <><b style={{ whiteSpace: 'nowrap' }}>{x.name}</b><div className="small muted">{x.provider}</div></> },
    { key: 'kind', header: 'Kind', cell: (x) => (standIn(x) ? <Tag tone="g">Stand-in, free</Tag> : <Tag tone="w">Real, billed</Tag>) },
    { key: 'on', header: 'State', cell: (x) => <button className="sm" aria-pressed={x.enabled} disabled={busy === x.name} onClick={() => act(x.name, () => PUT(`/v1/models/${encodeURIComponent(x.name)}`, { provider: x.provider, inputPerMTok: x.inputPerMTok, outputPerMTok: x.outputPerMTok, enabled: !x.enabled, capabilities: x.capabilities ?? [], ...(x.fallback ? { fallback: x.fallback } : {}), ...(x.contextWindow ? { contextWindow: x.contextWindow } : {}) }), x.enabled ? 'Switched off. Boxes that name it fall back or fail.' : 'Switched on.')}>{x.enabled ? 'On' : 'Off'}</button> },
    { key: 'caps', header: 'Capabilities', secondary: true, cell: (x) => (x.capabilities?.length ? <span className="row">{x.capabilities.map((c) => <Tag key={c}>{c}</Tag>)}</span> : <span className="muted small">Any</span>) },
    { key: 'in', header: 'Reading, per 1M', align: 'right', sort: (x) => x.inputPerMTok, cell: (x) => <span className="op-num">${x.inputPerMTok}</span> },
    { key: 'out', header: 'Writing, per 1M', align: 'right', sort: (x) => x.outputPerMTok, cell: (x) => <span className="op-num">${x.outputPerMTok}</span> },
    { key: 'limit', header: 'Largest input', align: 'right', secondary: true, cell: (x) => (x.contextWindow ? <span className="op-num">{num(x.contextWindow)}</span> : <span className="muted small">Automatic</span>) },
    { key: 'fb', header: 'Falls back to', secondary: true, cell: (x) => x.fallback ?? <span className="muted">Nothing</span> },
    { key: 'used', header: 'Last 30 days', cell: (x) => (used(x.name) ? <span className="small op-num">{num(used(x.name)!.calls)} calls, {usd(used(x.name)!.costUsd)}</span> : <span className="muted small">Not used</span>) },
  ]
  return (
    <>
      <PageHead title="Models" sub={"The models your boxes can call, what they cost and which are on. The fake provider uses free stand-ins for testing."} />
      <Section flush id="models" title="Available models">
        <Async state={m} what="models" rows={4}>{() => m.data!.length === 0 ? <EmptyState title="No models yet">Add one below. A workflow's boxes name the model they want, so the name must match.</EmptyState> : (
          <div className="scroll-x"><DataTable<Model> caption="Models, prices per million tokens" rows={m.data!} rowKey={(x) => x.name} columns={cols} /></div>
        )}</Async>
      </Section>
      <AddModel onDone={m.reload} models={m.data ?? []} />
    </>
  )
}

function AddModel({ onDone, models }: { onDone: () => void; models: Model[] }) {
  const [f, setF] = useState({ name: '', provider: 'anthropic', inp: '3', out: '15', fallback: '', limit: '', caps: [] as Cap[] })
  const { busy, act } = useAct(onDone)
  const names = models.map((x) => x.name)
  const bad = !f.name.trim() || !(Number(f.inp) >= 0) || !(Number(f.out) >= 0) || !(Number.isInteger(Number(f.limit)) && Number(f.limit) >= 0)
  // an empty box keeps what is saved, so changing a price does not lose the limit; 0 goes back to automatic
  const limit = () => (f.limit === '' ? models.find((x) => x.name === f.name.trim())?.contextWindow : Number(f.limit)) || undefined
  const toggleCap = (c: Cap) => setF((s) => ({ ...s, caps: s.caps.includes(c) ? s.caps.filter((x) => x !== c) : [...s.caps, c] }))
  return (
    <Section id="add" title="Add or change a model" hint="Enter the provider’s exact model ID. Set up keys in AI settings. Saving an existing ID changes its provider, prices and routing for this workspace.">
      <div className="form-grid">
        <label className="field">Name<input type="text" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="claude-sonnet" list="model-names" /><datalist id="model-names">{names.map((n) => <option key={n} value={n} />)}</datalist></label>
        <label className="field">Provider<select value={f.provider} onChange={(e) => setF({ ...f, provider: e.target.value })}><option>anthropic</option><option>openai</option><option>deepseek</option><option>compatible</option><option>fake</option></select></label>
        <label className="field">Reading price, dollars per million<input type="number" min={0} step="any" value={f.inp} onChange={(e) => setF({ ...f, inp: e.target.value })} /></label>
        <label className="field">Writing price, dollars per million<input type="number" min={0} step="any" value={f.out} onChange={(e) => setF({ ...f, out: e.target.value })} /></label>
        <label className="field">Falls back to (optional)<select value={f.fallback} onChange={(e) => setF({ ...f, fallback: e.target.value })}><option value="">Nothing</option>{names.filter((n) => n !== f.name).map((n) => <option key={n}>{n}</option>)}</select></label>
        <label className="field">Largest input, in tokens (optional)<input type="number" min={0} step={1} value={f.limit} onChange={(e) => setF({ ...f, limit: e.target.value })} placeholder="Automatic" /><span className="small muted">Empty keeps what is saved; 0 goes back to the published limit. A bigger input goes to the fallback, or fails before the call.</span></label>
        <div className="field">Capabilities<div className="row">{ALL_CAPS.map((c) => <label key={c} className="row small"><input type="checkbox" checked={f.caps.includes(c)} onChange={() => toggleCap(c)} /> {c}</label>)}</div></div>
      </div>
      <div className="row"><button className="pri" disabled={bad || busy === 'add'} onClick={async () => { if (await act('add', () => PUT(`/v1/models/${encodeURIComponent(f.name.trim())}`, { provider: f.provider, inputPerMTok: Number(f.inp), outputPerMTok: Number(f.out), enabled: true, capabilities: f.caps, ...(f.fallback ? { fallback: f.fallback } : {}), contextWindow: limit() }), 'Saved.')) setF({ ...f, name: '', limit: '', caps: [] }) }}>{busy === 'add' ? <Spinner /> : 'Save the model'}</button>{bad && <span className="small muted">Give it a name, prices of zero or more, and a whole number of tokens or nothing.</span>}</div>
    </Section>
  )
}
