import { useEffect, useState } from 'react'
import { POST, useGet } from '../api'
import type { UndoStack } from '../history'
import { Button, Card, Chip, Dialog, EmptyState, Field, Input, KIND_LABEL, Loading, Select, Textarea, toast } from '../ui'
import { ModelPolicyEditor, type ModelSpecUI } from './ModelPolicyEditor'

export type Edit =
  | { op: 'add-box'; use: string; label?: string }
  | { op: 'connect'; from: string; port?: string; to: string }
  | { op: 'disconnect'; from: string; port?: string; to: string }
  | { op: 'delete-box'; id: string }
  | { op: 'set-model'; id: string; model: ModelSpecUI; models?: Record<string, ModelSpecUI> }
  | { op: 'set-input'; id: string; in: Record<string, unknown>; over?: string }
  | { op: 'set-config'; id: string; label?: string; config: Record<string, unknown> }

const SAID: Record<Edit['op'], string> = {
  connect: 'Arrow added.',
  disconnect: 'Arrow removed.',
  'add-box': 'Box added.',
  'delete-box': 'Box deleted.',
  'set-model': 'Model policy saved.',
  'set-input': 'Inputs saved.',
  'set-config': 'Settings saved.',
}

/**
 * Sends one canvas change and reports what the server did, in its own words. `done` gets the answer (graph, compiler check).
 * With a `history`, an arrow or a new box can be undone and redone from the canvas toolbar or with Ctrl+Z.
 */
export function useEditor(client: string, done: (r: any) => void, history?: UndoStack) {
  const [busy, setBusy] = useState(false)
  const run = async (edit: Edit, o: { record?: boolean } = {}): Promise<any> => {
    setBusy(true)
    try {
      const r = await POST(`/api/clients/${client}/edit`, { edit })
      for (const n of r.notes ?? []) toast(n)
      if (!r.notes?.length) toast(SAID[edit.op])
      done(r)
      if (history && o.record !== false) {
        if (edit.op === 'connect' || edit.op === 'disconnect') {
          const back: Edit = edit.op === 'connect' ? { ...edit, op: 'disconnect' } : { ...edit, op: 'connect' }
          history.push({ label: edit.op === 'connect' ? 'Add arrow' : 'Remove arrow', undo: () => run(back, { record: false }).then(failIfMissing), redo: () => run(edit, { record: false }).then(failIfMissing) })
        } else if (edit.op === 'add-box' && r.id) {
          let made: string = r.id
          history.push({ label: 'Add box', undo: () => run({ op: 'delete-box', id: made }, { record: false }).then(failIfMissing), redo: () => run(edit, { record: false }).then((x) => { failIfMissing(x); made = x.id }) })
        }
      }
      return r
    } catch (e) {
      toast((e as Error).message, true)
      return undefined
    } finally {
      setBusy(false)
    }
  }
  return { run, busy }
}
const failIfMissing = (r: unknown) => { if (!r) throw new Error('The change was refused.') }

/** The library of boxes, with a search. Used by the Add box dialog and the panel under the canvas. */
function Library({ onAdd, busy }: { onAdd: (use: string) => void; busy: boolean }) {
  const comps = useGet<any[]>('/v1/components')
  const [q, setQ] = useState('')
  const shown = (comps.data ?? []).filter((c) => !q.trim() || `${c.name} ${c.description} ${c.kind}`.toLowerCase().includes(q.trim().toLowerCase()))
  const kinds = [...new Set(shown.map((c) => c.kind as string))]
  return (
    <div className="col">
      <Field label="Find a box"><Input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="email, decision, review..." /></Field>
      {!comps.data ? <Loading what="the library" /> : (
        <div className="palette" role="list" aria-label="Boxes you can add">
          {kinds.map((k) => (
            <div key={k} className="col" style={{ gap: 2 }}>
              <span className="small muted" style={{ fontWeight: 600 }}>{KIND_LABEL[k] ?? k}</span>
              {shown.filter((c) => c.kind === k).map((c) => (
                <div key={c.name} className="list-item" role="listitem" style={{ minHeight: 44, padding: 'var(--s2)' }}>
                  <span className="col" style={{ gap: 0, minWidth: 0, flex: '1 1 160px' }}><b style={{ overflowWrap: 'anywhere' }}>{c.name}</b><span className="small muted">{c.description}</span></span>
                  <Button size="sm" disabled={busy} onClick={() => onAdd(c.name)} aria-label={`Add ${c.name}`} icon="plus">Add</Button>
                </div>
              ))}
            </div>
          ))}
          {shown.length === 0 && <span className="muted small" style={{ padding: 'var(--s3)' }}>No box matches &ldquo;{q}&rdquo;.</span>}
        </div>
      )}
    </div>
  )
}

/** The canvas toolbar's Add box button opens this. Adding a box writes workflow.yaml; the new box then needs its arrows. */
export function AddBoxDialog({ ed, onClose }: { ed: ReturnType<typeof useEditor>; onClose: () => void }) {
  return (
    <Dialog title="Add a box" description="Pick a box from the library. It is added to the workflow and you draw its arrows next." size="lg" onClose={onClose} footer={<Button onClick={onClose}>Done</Button>}>
      <Library busy={ed.busy} onAdd={(use) => void ed.run({ op: 'add-box', use })} />
    </Dialog>
  )
}

/**
 * The editing tools under the canvas: a form to add an arrow (the same thing as dragging from an exit to a box, for keyboards
 * and phones) and the arrow that is selected. Every change rewrites workflow.yaml in the client folder and the compiler's
 * answer comes back; nothing is deployed, committed or pushed.
 */
export function CanvasEditor({ graph, ir, selectedBoxId, ed, selectedEdge, onClearEdge }: { graph: any; ir?: any; selectedBoxId?: string | null; ed: ReturnType<typeof useEditor>; selectedEdge?: any; onClearEdge: () => void }) {
  const [from, setFrom] = useState('')
  const [port, setPort] = useState('')
  const [to, setTo] = useState('')
  const [boxId, setBoxId] = useState('')
  const [cfgBoxId, setCfgBoxId] = useState('')
  const [spec, setSpec] = useState<ModelSpecUI | undefined>()
  const [roles, setRoles] = useState<Record<string, ModelSpecUI>>({})
  const modelsReq = useGet<{ name: string }[]>('/v1/models')
  const modelNames = (modelsReq.data ?? []).map((m) => m.name)
  const nodes: any[] = graph?.nodes ?? []
  const modelNodes = nodes.filter((n) => n.kind === 'agent' || n.kind === 'route' || n.kind === 'long-agent' || n.model !== undefined)
  const pickedNode = modelNodes.find((n) => n.id === boxId)
  useEffect(() => {
    if (!pickedNode) return
    setSpec((pickedNode.model as ModelSpecUI | undefined) ?? modelNames[0] ?? '')
    setRoles((pickedNode.models as Record<string, ModelSpecUI> | undefined) ?? {})
  }, [boxId])
  useEffect(() => {
    if (selectedBoxId && nodes.some((n) => n.id === selectedBoxId)) setCfgBoxId(selectedBoxId)
  }, [selectedBoxId])
  const f = nodes.find((n) => n.id === from)
  const exits: string[] = f?.exits?.length ? f.exits : ['default']
  const ready = !!from && !!to && !(exits.length > 1 && !port)

  return (
    <div className="col">
      <Card title="Arrows and boxes" description={<>Changes write <code>workflow.yaml</code> and the compiler checks them. Nothing is deployed or committed.</>}>
        <div className="split">
          <form className="col" onSubmit={(e) => { e.preventDefault(); if (ready) void ed.run({ op: 'connect', from, port: exits.length > 1 ? port : undefined, to }) }}>
            <h3>Connect two boxes</h3>
            <p className="muted small">Drag from the dot at the edge of a box onto another box, or choose them here.</p>
            <Field label="From"><Select value={from} onChange={(e) => { setFrom(e.target.value); setPort('') }}><option value="">Pick a box</option>{nodes.map((n) => <option key={n.id} value={n.id}>{n.label}</option>)}</Select></Field>
            {exits.length > 1 && <Field label="Exit" help="This box has several exits. Say which one the arrow starts from."><Select value={port} onChange={(e) => setPort(e.target.value)}><option value="">Pick an exit</option>{exits.map((x) => <option key={x}>{x}</option>)}</Select></Field>}
            <Field label="To"><Select value={to} onChange={(e) => setTo(e.target.value)}><option value="">Pick a box</option>{nodes.filter((n) => n.id !== from).map((n) => <option key={n.id} value={n.id}>{n.label}</option>)}</Select></Field>
            <div className="row"><Button variant="primary" type="submit" loading={ed.busy} disabled={!ready}>Add the arrow</Button>{!ready && <span className="small muted">Pick where the arrow starts and where it ends.</span>}</div>
          </form>
          <div className="col">
            <h3>Selected arrow</h3>
            {selectedEdge ? (
              <div className="col">
                <span>{nodes.find((n) => n.id === selectedEdge.from)?.label ?? selectedEdge.from} <Chip>{selectedEdge.port}</Chip> to {nodes.find((n) => n.id === selectedEdge.to)?.label ?? selectedEdge.to}</span>
                <div className="row"><Button variant="danger" loading={ed.busy} icon="trash" onClick={async () => { await ed.run({ op: 'disconnect', from: selectedEdge.from, port: selectedEdge.port, to: selectedEdge.to }); onClearEdge() }}>Remove the arrow</Button><span className="small muted">You can undo it.</span></div>
              </div>
            ) : <EmptyState icon="workflow" title="No arrow selected">Click an arrow on the canvas to select it, then remove it here or press Delete. To delete a box, click it and use Delete this box in its Manage tab, or select it and press Delete.</EmptyState>}
          </div>
        </div>
      </Card>
      {ir && nodes.length > 0 && (
        <BoxConfigEditor nodes={nodes} ir={ir} boxId={cfgBoxId} onBoxChange={setCfgBoxId} ed={ed} />
      )}
      {modelNodes.length > 0 && (
        <Card title="Box model policy" description="Configure single or multi-model policies (fallback, cascade, route, consensus) per box.">
          <div className="col">
            <Field label="Box">
              <Select value={boxId} onChange={(e) => setBoxId(e.target.value)}>
                <option value="">Pick a box</option>
                {modelNodes.map((n) => <option key={n.id} value={n.id}>{n.label} ({n.use})</option>)}
              </Select>
            </Field>
            {pickedNode && spec !== undefined && (
              <>
                <ModelPolicyEditor value={spec} models={modelNames} onChange={(next) => next !== undefined && setSpec(next)} />
                {pickedNode.use === 'agents/long-run' && (
                  <div className="col" style={{ gap: 'var(--s1)' }}>
                    <span className="small muted">Optional per-role model overrides (leave blank to use default):</span>
                    {(['plan', 'step', 'subagent', 'compact', 'replan'] as const).map((role) => (
                      <Field key={role} label={`Role: ${role}`}>
                        <Select value={typeof roles[role] === 'string' ? roles[role] : ''} onChange={(e) => { const next = { ...roles }; if (e.target.value) next[role] = e.target.value; else delete next[role]; setRoles(next) }}>
                          <option value="">Use box default</option>
                          {modelNames.map((m) => <option key={m} value={m}>{m}</option>)}
                        </Select>
                      </Field>
                    ))}
                  </div>
                )}
                <div className="row">
                  <Button variant="primary" loading={ed.busy} onClick={() => void ed.run({ op: 'set-model', id: pickedNode.id, model: spec, ...(Object.keys(roles).length ? { models: roles } : {}) })}>Save model policy</Button>
                </div>
              </>
            )}
          </div>
        </Card>
      )}
    </div>
  )
}

function parseValueText(raw: string): unknown {
  const t = raw.trim()
  if (t.startsWith('{') || t.startsWith('[') || t === 'true' || t === 'false' || t === 'null' || (/^-?\d+(\.\d+)?$/.test(t) && t !== '')) {
    try { return JSON.parse(t) } catch { return raw }
  }
  return raw
}

function formatValueText(v: unknown): string {
  if (typeof v === 'string') return v
  return JSON.stringify(v)
}

/**
 * Editor for a box's label, reliability settings (tries, timeout, on_fail), component settings, and input mappings (`in:` / `over:`).
 * Saves directly to `workflow.yaml` and runs the compiler check immediately.
 */
function BoxConfigEditor({ nodes, ir, boxId, onBoxChange, ed }: { nodes: any[]; ir: any; boxId: string; onBoxChange: (id: string) => void; ed: ReturnType<typeof useEditor> }) {
  const irNode = boxId ? ir?.nodes?.[boxId] : undefined
  const graphNode = nodes.find((n) => n.id === boxId)
  const [label, setLabel] = useState('')
  const [tries, setTries] = useState('')
  const [timeout, setTimeoutVal] = useState('')
  const [onFail, setOnFail] = useState('')
  const [extraCfg, setExtraCfg] = useState('{}')
  const [over, setOver] = useState('')
  const [inRows, setInRows] = useState<{ k: string; v: string }[]>([])

  useEffect(() => {
    if (!irNode) return
    const cfg = { ...(irNode.config ?? {}) }
    setLabel(irNode.label ?? '')
    setTries(cfg.tries !== undefined ? String(cfg.tries) : '')
    setTimeoutVal(cfg.timeout !== undefined ? String(cfg.timeout) : '')
    setOnFail(cfg.on_fail !== undefined ? String(cfg.on_fail) : '')
    delete cfg.tries
    delete cfg.timeout
    delete cfg.on_fail
    setExtraCfg(Object.keys(cfg).length ? JSON.stringify(cfg, null, 2) : '{}')
    setOver(irNode.over ?? '')
    setInRows(Object.entries(irNode.in ?? {}).map(([k, v]) => ({ k, v: formatValueText(v) })))
  }, [boxId, JSON.stringify(irNode)])

  const pathSuggestions = [
    '$.trigger.subject',
    '$.trigger.body',
    '$.trigger.from',
    '$.trigger.attachments',
    '$.item',
    ...nodes.filter((n) => n.id !== boxId).map((n) => `$.nodes.${n.id}`),
  ]

  const saveConfig = () => {
    let parsedExtra: Record<string, unknown> = {}
    if (extraCfg.trim()) {
      try {
        const p = JSON.parse(extraCfg)
        if (!p || typeof p !== 'object' || Array.isArray(p)) return toast('Component settings must be a JSON object.', true)
        parsedExtra = p as Record<string, unknown>
      } catch (e) {
        return toast(`Invalid JSON in component settings: ${(e as Error).message}`, true)
      }
    }
    const nextCfg: Record<string, unknown> = { ...parsedExtra }
    if (tries.trim()) {
      const n = Number(tries)
      if (!Number.isInteger(n) || n < 1) return toast('Tries must be a positive whole number.', true)
      nextCfg.tries = n
    }
    if (timeout.trim()) {
      const n = Number(timeout)
      if (!Number.isFinite(n) || n <= 0) return toast('Timeout must be a positive number of seconds.', true)
      nextCfg.timeout = n
    }
    if (onFail) nextCfg.on_fail = onFail
    void ed.run({ op: 'set-config', id: boxId, label, config: nextCfg })
  }

  const saveInputs = () => {
    const nextIn: Record<string, unknown> = {}
    for (const r of inRows) {
      const k = r.k.trim()
      if (!k) continue
      nextIn[k] = parseValueText(r.v)
    }
    void ed.run({ op: 'set-input', id: boxId, in: nextIn, ...(graphNode?.kind === 'for-each' ? { over } : {}) })
  }

  return (
    <Card title="Box inputs & settings" description="Edit a box's input mappings, retries, timeout, and settings in workflow.yaml.">
      <div className="col">
        <Field label="Box">
          <Select value={boxId} onChange={(e) => onBoxChange(e.target.value)}>
            <option value="">Pick a box</option>
            {nodes.map((n) => <option key={n.id} value={n.id}>{n.label} ({n.use})</option>)}
          </Select>
        </Field>
        {irNode && (
          <div className="split">
            <div className="col">
              <h3>Settings</h3>
              <Field label="Label"><Input type="text" value={label} onChange={(e) => setLabel(e.target.value)} placeholder={boxId} /></Field>
              <div className="row">
                <Field label="Tries"><Input type="number" min={1} style={{ width: 90 }} value={tries} onChange={(e) => setTries(e.target.value)} placeholder="default" /></Field>
                <Field label="Timeout (s)"><Input type="number" min={1} style={{ width: 100 }} value={timeout} onChange={(e) => setTimeoutVal(e.target.value)} placeholder="120" /></Field>
                <Field label="On fail">
                  <Select value={onFail} onChange={(e) => setOnFail(e.target.value)}>
                    <option value="">stop (default)</option>
                    <option value="stop">stop</option>
                    <option value="skip">skip</option>
                  </Select>
                </Field>
              </div>
              <Field label="Component settings (JSON)" help="Box-specific settings such as connection, prompt, classes, checks, or rules.">
                <Textarea className="mono" rows={5} value={extraCfg} onChange={(e) => setExtraCfg(e.target.value)} spellCheck={false} />
              </Field>
              <div className="row"><Button variant="primary" loading={ed.busy} onClick={saveConfig}>Save settings</Button></div>
            </div>
            <div className="col">
              <h3>Inputs</h3>
              <datalist id="jiffy-path-suggestions">{pathSuggestions.map((s) => <option key={s} value={s} />)}</datalist>
              {graphNode?.kind === 'for-each' && (
                <Field label="Repeats over (path)" help="List expression, e.g. $.trigger.attachments">
                  <Input type="text" list="jiffy-path-suggestions" value={over} onChange={(e) => setOver(e.target.value)} placeholder="$.trigger.attachments" />
                </Field>
              )}
              {inRows.length === 0 ? <span className="small muted">No input fields mapped yet.</span> : inRows.map((r, i) => (
                <div key={i} className="row" style={{ gap: 'var(--s1)', flexWrap: 'nowrap', alignItems: 'flex-end' }}>
                  <Field label={i === 0 ? 'Field' : ''}><Input type="text" value={r.k} onChange={(e) => setInRows((prev) => prev.map((x, j) => (j === i ? { ...x, k: e.target.value } : x)))} placeholder="field" aria-label="Input field name" /></Field>
                  <Field label={i === 0 ? 'Value or path' : ''}><Input type="text" list="jiffy-path-suggestions" value={r.v} onChange={(e) => setInRows((prev) => prev.map((x, j) => (j === i ? { ...x, v: e.target.value } : x)))} placeholder="$.trigger.body" aria-label="Input value or path" /></Field>
                  <Button size="sm" onClick={() => setInRows((prev) => prev.filter((_, j) => j !== i))} aria-label="Remove input">Remove</Button>
                </div>
              ))}
              <div className="row">
                <Button size="sm" icon="plus" onClick={() => setInRows((prev) => [...prev, { k: '', v: '' }])}>Add input</Button>
                <Button variant="primary" loading={ed.busy} onClick={saveInputs}>Save inputs</Button>
              </div>
            </div>
          </div>
        )}
      </div>
    </Card>
  )
}
