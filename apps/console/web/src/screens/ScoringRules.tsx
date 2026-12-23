import { useMemo, useState } from 'react'
import { ApiError, PUT, useGet } from '../api'
import { Button, Dialog, Field, Input, Select, toast } from '../ui'
import type { Case } from './TestCaseDialogs'

/** How a test set is compared, field by field. A field with no rule must be exactly equal. The server checks the rules. */

export interface Rule { path: string; type: string; tolerance?: number; judgeId?: string }
interface Judge { id: string; name: string; nodeId: string }
interface Row { id: number; path: string; type: string; tolerance: string; judgeId: string }

type Kind = 'number' | 'text' | 'list' | 'other'

/** Every field the cases expect, with the kinds of value seen there. `[*]` stands for every item of a list. */
function fieldsOf(cases: Case[]): Map<string, Set<Kind>> {
  const out = new Map<string, Set<Kind>>()
  const walk = (v: unknown, path: string) => {
    if (path && path !== 'nodes') {
      if (!out.has(path)) out.set(path, new Set())
      out.get(path)!.add(typeof v === 'number' ? 'number' : typeof v === 'string' ? 'text' : Array.isArray(v) ? 'list' : 'other')
    }
    if (Array.isArray(v)) v.forEach((x) => walk(x, `${path}[*]`))
    else if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k)
  }
  for (const c of cases) walk(c.expected, '')
  return out
}

/** A judge reads one box, so it can check a field of that box, outside any list. */
const judgesFor = (judges: Judge[], path: string) => (path.includes('[') ? [] : judges.filter((j) => path.startsWith(`nodes.${j.nodeId}.`)))

const TYPES: { id: string; label: string; needs?: Kind }[] = [
  { id: 'ignore', label: 'Ignore it' },
  { id: 'number', label: 'A number, within a tolerance', needs: 'number' },
  { id: 'text', label: 'The same text, ignoring case and spaces', needs: 'text' },
  { id: 'contains', label: 'Text that contains what is expected', needs: 'text' },
  { id: 'unordered', label: 'A list in any order', needs: 'list' },
  { id: 'judge', label: 'Ask a judge', needs: 'text' },
]

export function ScoringRules({ workflow, cases, rules, onSaved, onClose }: { workflow: string; cases: Case[]; rules: Rule[]; onSaved: () => void; onClose: () => void }) {
  const judges = useGet<Judge[]>(`/v1/judges?workflow=${encodeURIComponent(workflow)}`)
  const fields = useMemo(() => fieldsOf(cases), [cases])
  const [rows, setRows] = useState<Row[]>(() => rules.map((r, i) => ({ id: i, path: r.path, type: r.type, tolerance: String(r.tolerance ?? ''), judgeId: r.judgeId ?? '' })))
  const [problems, setProblems] = useState<string[]>([])
  const [busy, setBusy] = useState(false)

  const paths = [...new Set([...fields.keys(), ...rows.map((r) => r.path).filter(Boolean)])].sort()
  /** What can be chosen for a field. A saved choice stays listed even when no case has that field any more. */
  const typesFor = (row: Row) => TYPES.filter((t) => t.id === row.type || !t.needs || (fields.get(row.path)?.has(t.needs) && (t.id !== 'judge' || judgesFor(judges.data ?? [], row.path).length > 0)))
  const set = (id: number, patch: Partial<Row>) => { setProblems([]); setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r))) }
  const pickField = (row: Row, path: string) => {
    const next = { ...row, path, judgeId: '' }
    set(row.id, { path, judgeId: '', type: typesFor({ ...next, type: '' }).some((t) => t.id === row.type) ? row.type : '' })
  }
  const unfinished = rows.some((r) => !r.path || !r.type || (r.type === 'number' && !r.tolerance.trim()) || (r.type === 'judge' && !r.judgeId))

  const save = async () => {
    setBusy(true)
    setProblems([])
    try {
      const out: Rule[] = rows.map((r) => ({ path: r.path, type: r.type, ...(r.type === 'number' ? { tolerance: Number(r.tolerance) } : {}), ...(r.type === 'judge' ? { judgeId: r.judgeId } : {}) }))
      const res = await PUT<{ changed: boolean }>(`/v1/workflows/${workflow}/test-rules`, { rules: out })
      toast(res.changed ? 'Scoring rules saved. Score the deployments again.' : 'Nothing changed.')
      onSaved()
      onClose()
    } catch (e) {
      setProblems(e instanceof ApiError && Array.isArray(e.body?.errors) ? e.body.errors : [(e as Error).message])
      setBusy(false)
    }
  }

  return (
    <Dialog as="form" size="lg" onSubmit={() => { if (!unfinished) void save() }} busy={busy} onClose={onClose} title="Scoring rules"
      description="A field with no rule must be exactly what the case expects. A rule applies to every case of this workflow."
      footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button type="submit" variant="primary" loading={busy} disabled={unfinished}>Save the rules</Button></>}>
      <div className="col">
        {rows.length === 0 && <p className="muted small">No rules yet. Every expected field must match exactly.</p>}
        {rows.map((r, n) => {
          const choices = judgesFor(judges.data ?? [], r.path)
          return (
            <fieldset key={r.id} className="card col" style={{ margin: 0 }}>
              <legend className="sr">Rule {n + 1}</legend>
              <Field label="Field">
                <Select value={r.path} onChange={(e) => pickField(r, e.target.value)}>
                  <option value="" disabled>Choose a field</option>
                  {paths.map((p) => <option key={p} value={p} disabled={p !== r.path && rows.some((o) => o.path === p)}>{p}</option>)}
                </Select>
              </Field>
              <Field label="Passes when it is">
                <Select value={r.type} disabled={!r.path} onChange={(e) => set(r.id, { type: e.target.value })}>
                  <option value="" disabled>Choose how to compare</option>
                  {typesFor(r).map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                </Select>
              </Field>
              {r.type === 'number' && (
                <Field label="Tolerance" help="How far from the expected number still passes.">
                  <Input type="number" min="0" step="any" value={r.tolerance} onChange={(e) => set(r.id, { tolerance: e.target.value })} />
                </Field>
              )}
              {r.type === 'judge' && (
                <Field label="Judge" help="Asked only when the text differs. It reads the input and the whole output of its box, not the expected text. Each question is a model call, which the cost estimate does not include.">
                  <Select value={r.judgeId} onChange={(e) => set(r.id, { judgeId: e.target.value })}>
                    <option value="" disabled>Choose a judge</option>
                    {choices.map((j) => <option key={j.id} value={j.id}>{j.name}</option>)}
                  </Select>
                </Field>
              )}
              <div className="row"><Button size="sm" aria-label={`Remove rule ${n + 1}`} onClick={() => { setProblems([]); setRows((rs) => rs.filter((x) => x.id !== r.id)) }}>Remove</Button></div>
            </fieldset>
          )
        })}
        <div className="row"><Button size="sm" disabled={!paths.length} onClick={() => setRows((rs) => [...rs, { id: Math.max(-1, ...rs.map((x) => x.id)) + 1, path: '', type: '', tolerance: '', judgeId: '' }])}>Add a rule</Button></div>
        {!paths.length && <p className="muted small">Add a test case first. Its expected fields can then have rules.</p>}
        <p className="muted small">To have a judge decide a free-text field, first create one for that box on the <a href="#/judges">Judges screen</a>.</p>
        <p className="muted small">Saving a change removes the earlier results of every case. Score the deployments again afterwards.</p>
        {problems.length > 0 && <div className="notice bad" role="alert"><ul className="notice-body" style={{ margin: 0, paddingLeft: 'var(--s4)' }}>{problems.map((p, i) => <li key={i}>{p}</li>)}</ul></div>}
      </div>
    </Dialog>
  )
}
