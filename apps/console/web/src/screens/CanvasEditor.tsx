import { useEffect, useState } from 'react'
import { POST, useGet } from '../api'
import type { UndoStack } from '../history'
import { Button, Dialog, Field, IconButton, Input, KIND_LABEL, Loading, Select, Textarea, toast, useDialog } from '../ui'
import { modelLabel, useLocalModels } from '../RunWith'
import { ModelPolicyEditor, type ModelSpecUI } from './ModelPolicyEditor'
import { plainFields, savedSettings, splitSettings, type PlainField } from '../plain-settings'
import { PlainSettings } from '../workflow/PlainSettings'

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
  'add-box': 'Step added.',
  'delete-box': 'Step deleted.',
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
  const run = async (edit: Edit, o: { record?: boolean; quiet?: boolean } = {}): Promise<any> => {
    setBusy(true)
    try {
      const r = await POST(`/api/clients/${client}/edit`, { edit })
      if (!o.quiet) {
        for (const n of r.notes ?? []) toast(n)
        if (!r.notes?.length) toast(SAID[edit.op])
      }
      done(r)
      if (history && o.record !== false) {
        if (edit.op === 'connect' || edit.op === 'disconnect') {
          const back: Edit = edit.op === 'connect' ? { ...edit, op: 'disconnect' } : { ...edit, op: 'connect' }
          history.push({ label: edit.op === 'connect' ? 'Add arrow' : 'Remove arrow', undo: () => run(back, { record: false }).then(failIfMissing), redo: () => run(edit, { record: false }).then(failIfMissing) })
        } else if (edit.op === 'add-box' && r.id) {
          let made: string = r.id
          history.push({ label: 'Add step', undo: () => run({ op: 'delete-box', id: made }, { record: false }).then(failIfMissing), redo: () => run(edit, { record: false }).then((x) => { failIfMissing(x); made = x.id }) })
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

/** The library of boxes, with a search. Used by the Add a step dialog. */
function Library({ onAdd, busy }: { onAdd: (use: string) => void; busy: boolean }) {
  const comps = useGet<any[]>('/v1/components')
  const [q, setQ] = useState('')
  const shown = (comps.data ?? []).filter((c) => !q.trim() || `${c.name} ${c.description} ${c.kind}`.toLowerCase().includes(q.trim().toLowerCase()))
  const kinds = [...new Set(shown.map((c) => c.kind as string))]
  return (
    <div className="col">
      <Field label="Find a step"><Input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="email, decision, review..." /></Field>
      {!comps.data ? <Loading what="the library" /> : (
        <div className="palette" role="list" aria-label="Steps you can add">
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
          {shown.length === 0 && <span className="muted small" style={{ padding: 'var(--s3)' }}>No step matches &ldquo;{q}&rdquo;.</span>}
        </div>
      )}
    </div>
  )
}

/** The canvas toolbar's Add box button opens this. Adding a box writes workflow.yaml; the new box then needs its arrows. */
export function AddBoxDialog({ ed, onClose }: { ed: ReturnType<typeof useEditor>; onClose: () => void }) {
  return (
    <Dialog title="Add a step" description="It is added to the workflow. You draw its arrows next." size="lg" onClose={onClose} footer={<Button onClick={onClose}>Done</Button>}>
      <Library busy={ed.busy} onAdd={(use) => void ed.run({ op: 'add-box', use })} />
    </Dialog>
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

const COMMON_PATHS = ['$.trigger.subject', '$.trigger.body', '$.trigger.from', '$.trigger.attachments', '$.item']
const ROLES = ['plan', 'step', 'subagent', 'compact', 'replan'] as const

interface Form { label: string; tries: string; timeout: string; onFail: string; model?: ModelSpecUI; roles: Record<string, ModelSpecUI>; shown: PlainField[]; plain: Record<string, unknown>; more: string; over: string; rows: { k: string; v: string }[] }
function formOf(node: any, fields: PlainField[] = []): Form {
  const { tries, timeout, on_fail, model, models, ...others } = node.config ?? {}
  const { shown, plain, rest: more } = splitSettings(fields, others)
  return {
    label: node.label ?? '', tries: tries === undefined ? '' : String(tries), timeout: timeout === undefined ? '' : String(timeout), onFail: on_fail ?? '', model, roles: models ?? {}, shown, plain,
    more: Object.keys(more).length ? JSON.stringify(more, null, 2) : '', over: node.over ?? '',
    rows: Object.entries(node.in ?? {}).map(([k, v]) => ({ k, v: formatValueText(v) })),
  }
}
/** The settings as workflow.yaml holds them, or why they cannot be saved. */
function configOf(f: Form): Record<string, unknown> | string {
  let more: unknown = {}
  if (f.more.trim()) {
    try { more = JSON.parse(f.more) } catch (e) { return `The other settings are not valid JSON: ${(e as Error).message}` }
    if (!more || typeof more !== 'object' || Array.isArray(more)) return 'The other settings must be a JSON object.'
  }
  const cfg: Record<string, unknown> = { ...(more as Record<string, unknown>) }
  try { Object.assign(cfg, savedSettings(f.shown, f.plain)) } catch (e) { return (e as Error).message }
  if (f.tries.trim()) {
    const n = Number(f.tries)
    if (!Number.isInteger(n) || n < 1) return 'Tries must be a whole number of 1 or more.'
    cfg.tries = n
  }
  if (f.timeout.trim()) {
    const n = Number(f.timeout)
    if (!Number.isFinite(n) || n <= 0) return 'The time limit must be a number of seconds above 0.'
    cfg.timeout = n
  }
  if (f.onFail) cfg.on_fail = f.onFail
  if (f.model !== undefined) cfg.model = f.model
  if (Object.keys(f.roles).length) cfg.models = f.roles
  return cfg
}

/** Everything about one step that can be changed on the screen: its name, limits, model, inputs and arrows. It is written to workflow.yaml and checked. */
export function StepSettings({ id, graph, ir, ed, onDelete }: { id: string; graph: any; ir: any; ed: ReturnType<typeof useEditor>; onDelete: () => void }) {
  const nodes: any[] = graph.nodes
  const node = ir.nodes[id]
  const g = nodes.find((n) => n.id === id)
  const saved = JSON.stringify(node)
  const part = (useGet<any[]>('/v1/components').data ?? []).find((c) => c.name === node.use)
  const fields = plainFields(part?.config)
  const [f, setF] = useState<Form>(() => formOf(node, fields))
  useEffect(() => setF(formOf(node, fields)), [id, saved, !!part])
  const models = [...useLocalModels(), ...(useGet<{ name: string }[]>('/v1/models').data ?? []).map((m) => m.name)]
  const set = (patch: Partial<Form>) => setF((x) => ({ ...x, ...patch }))
  const row = (i: number, patch: Partial<{ k: string; v: string }>) => set({ rows: f.rows.map((r, j) => (j === i ? { ...r, ...patch } : r)) })
  const was = formOf(node, fields)
  const { rows, over, ...rest } = f
  const { rows: wasRows, over: wasOver, ...wasRest } = was
  const configChanged = JSON.stringify(rest) !== JSON.stringify(wasRest)
  const inputsChanged = JSON.stringify([rows, over]) !== JSON.stringify([wasRows, wasOver])
  const usesModel = g?.kind === 'agent' || g?.kind === 'route' || g?.kind === 'long-agent' || f.model !== undefined
  const save = async () => {
    const cfg = configOf(f)
    if (typeof cfg === 'string') return toast(cfg, true)
    const inputs = Object.fromEntries(rows.filter((r) => r.k.trim()).map((r) => [r.k.trim(), parseValueText(r.v)]))
    if (configChanged && !(await ed.run({ op: 'set-config', id, label: f.label, config: cfg }, { quiet: true }))) return
    if (inputsChanged && !(await ed.run({ op: 'set-input', id, in: inputs, ...(g?.kind === 'for-each' ? { over } : {}) }, { quiet: true }))) return
    toast('Saved to workflow.yaml.')
  }
  const paths = [...COMMON_PATHS, ...nodes.filter((n) => n.id !== id).map((n) => `$.nodes.${n.id}`)]
  return (
    <div className="col wf-settings">
      <form className="col" onSubmit={(e) => { e.preventDefault(); void save() }}>
        <Field label="Name"><Input type="text" value={f.label} onChange={(e) => set({ label: e.target.value })} placeholder={id} /></Field>
        {g?.kind !== 'trigger' && (
          <div className="wf-three">
            <Field label="Tries"><Input type="number" min={1} value={f.tries} onChange={(e) => set({ tries: e.target.value })} placeholder="default" /></Field>
            <Field label="Time limit (seconds)"><Input type="number" min={1} value={f.timeout} onChange={(e) => set({ timeout: e.target.value })} placeholder="120" /></Field>
            <Field label="When it fails"><Select value={f.onFail} onChange={(e) => set({ onFail: e.target.value })}><option value="">Stop the run (default)</option><option value="stop">Stop the run</option><option value="skip">Skip this step</option></Select></Field>
          </div>
        )}
        {usesModel && <ModelPolicyEditor value={f.model} models={models} allowKeepSame keepLabel="The usual model of this step" onChange={(model) => set({ model })} />}
        {node.use === 'agents/long-run' && (
          <details><summary>Another model for a part of the work</summary>
            {ROLES.map((r) => (
              <Field key={r} label={r}><Select value={typeof f.roles[r] === 'string' ? (f.roles[r] as string) : ''} onChange={(e) => { const roles = { ...f.roles }; if (e.target.value) roles[r] = e.target.value; else delete roles[r]; set({ roles }) }}><option value="">The model above</option>{models.map((m) => <option key={m} value={m}>{modelLabel(m)}</option>)}</Select></Field>
            ))}
          </details>
        )}
        <PlainSettings fields={f.shown} values={f.plain} onChange={(plain) => set({ plain })} />
        {g?.kind !== 'trigger' && (
          <fieldset className="wf-set">
            <legend>What it receives</legend>
            <datalist id="wf-paths">{paths.map((p) => <option key={p} value={p} />)}</datalist>
            {g?.kind === 'for-each' && <Field label="Repeats for each of"><Input type="text" list="wf-paths" value={over} onChange={(e) => set({ over: e.target.value })} placeholder="$.trigger.attachments" /></Field>}
            {rows.map((r, i) => (
              <div key={i} className="wf-input">
                <Input type="text" value={r.k} onChange={(e) => row(i, { k: e.target.value })} aria-label={`Name of field ${i + 1}`} placeholder="field" />
                <Input type="text" list="wf-paths" value={r.v} onChange={(e) => row(i, { v: e.target.value })} aria-label={`Where ${r.k || `field ${i + 1}`} comes from`} placeholder="$.trigger.body" />
                <IconButton icon="x" label={`Remove ${r.k || `field ${i + 1}`}`} onClick={() => set({ rows: rows.filter((_, j) => j !== i) })} />
              </div>
            ))}
            <div className="row"><Button size="sm" type="button" icon="plus" onClick={() => set({ rows: [...rows, { k: '', v: '' }] })}>Add a field</Button></div>
          </fieldset>
        )}
        <details><summary>Other settings</summary><Field label="Settings of this step, as JSON"><Textarea className="mono" rows={7} value={f.more} onChange={(e) => set({ more: e.target.value })} spellCheck={false} placeholder="{}" /></Field></details>
        <div className="row"><Button variant="primary" type="submit" loading={ed.busy} disabled={!configChanged && !inputsChanged}>Save</Button>{(configChanged || inputsChanged) && <Button type="button" onClick={() => setF(was)}>Undo my changes</Button>}</div>
      </form>
      <Arrows id={id} graph={graph} ed={ed} />
      <div className="row"><Button variant="danger" icon="trash" disabled={ed.busy} onClick={onDelete}>Delete this step</Button></div>
    </div>
  )
}

/** The arrows that leave a step, and a form to add one: the same thing as dragging, for keyboards and phones. */
function Arrows({ id, graph, ed }: { id: string; graph: any; ed: ReturnType<typeof useEditor> }) {
  const nodes: any[] = graph.nodes
  const nameOf = (x: string) => nodes.find((n) => n.id === x)?.label ?? x
  const me = nodes.find((n) => n.id === id)
  const exits: string[] = me?.exits?.length ? me.exits : ['default']
  const [port, setPort] = useState('')
  const [to, setTo] = useState('')
  useEffect(() => { setPort(''); setTo('') }, [id])
  const out: any[] = graph.edges.filter((e: any) => e.from === id)
  const ready = !!to && (exits.length < 2 || !!port)
  return (
    <fieldset className="wf-set">
      <legend>What comes next</legend>
      {out.map((e) => (
        <div key={e.id} className="wf-arrow">
          <span>{exits.length > 1 && <span className="muted">{e.port}: </span>}{nameOf(e.to)}</span>
          <IconButton icon="x" label={`Remove the arrow to ${nameOf(e.to)}`} disabled={ed.busy} onClick={() => void ed.run({ op: 'disconnect', from: id, port: e.port, to: e.to })} />
        </div>
      ))}
      <form className="wf-add" onSubmit={(e) => { e.preventDefault(); if (ready) void ed.run({ op: 'connect', from: id, port: exits.length > 1 ? port : undefined, to }).then((r) => r && setTo('')) }}>
        {exits.length > 1 && <Select aria-label="When the exit is" value={port} onChange={(e) => setPort(e.target.value)}><option value="">On which exit</option>{exits.map((x) => <option key={x}>{x}</option>)}</Select>}
        <Select aria-label="Next step" value={to} onChange={(e) => setTo(e.target.value)}><option value="">Pick the next step</option>{nodes.filter((n) => n.id !== id && n.kind !== 'trigger').map((n) => <option key={n.id} value={n.id}>{n.label}</option>)}</Select>
        <Button type="submit" size="sm" loading={ed.busy} disabled={!ready}>Add arrow</Button>
      </form>
    </fieldset>
  )
}

/** The drawer of one arrow. */
export function ArrowDrawer({ edge, graph, ed, onClose, onDelete }: { edge: any; graph: any; ed: ReturnType<typeof useEditor>; onClose: () => void; onDelete: () => void }) {
  const dialog = useDialog<HTMLElement>({ modal: false })
  const nameOf = (x: string) => graph.nodes.find((n: any) => n.id === x)?.label ?? x
  const exits: string[] = graph.nodes.find((n: any) => n.id === edge.from)?.exits ?? []
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && !document.querySelector('.modal') && onClose()
    addEventListener('keydown', k)
    return () => removeEventListener('keydown', k)
  }, [onClose])
  return (
    <aside ref={dialog} className="drawer wf-arrow-drawer" role="dialog" aria-label="Arrow">
      <div className="dhead"><b>Arrow</b><IconButton icon="x" label="Close" onClick={onClose} /></div>
      <div className="dbody">
        <p>After <b>{nameOf(edge.from)}</b>{exits.length > 1 && <> with <b>{edge.port}</b></>}, go to <b>{nameOf(edge.to)}</b>.</p>
        <div className="row"><Button variant="danger" icon="trash" loading={ed.busy} onClick={onDelete}>Remove this arrow</Button></div>
      </div>
    </aside>
  )
}
