import { newRow, type PlainField } from '../plain-settings'
import { Button, Field, IconButton, Input, Select, Textarea } from '../ui'

type Values = Record<string, unknown>

/** The fields for the settings that a part gives a name to. See plain-settings.ts. */
export function PlainSettings({ fields, values, onChange }: { fields: PlainField[]; values: Values; onChange: (v: Values) => void }) {
  return <>{fields.map((f) => <One key={f.key} f={f} value={values[f.key]} onChange={(v) => onChange({ ...values, [f.key]: v })} />)}</>
}

function One({ f, value, onChange }: { f: PlainField; value: unknown; onChange: (v: unknown) => void }) {
  if (f.kind === 'rows') return <Rows f={f} rows={(value ?? f.fallback ?? []) as Values[]} onChange={onChange} />
  if (f.kind === 'yes') {
    return <label className="check-row"><input type="checkbox" checked={(value ?? f.fallback ?? false) as boolean} onChange={(e) => onChange(e.target.checked)} /><span>{f.label}{f.help && <><br /><span className="small muted">{f.help}</span></>}</span></label>
  }
  const given = (value ?? '') as string | number
  return (
    <Field label={f.label} help={f.help} optional={!f.required && f.kind !== 'choice'}>
      {f.kind === 'choice' ? <Select value={(value ?? f.fallback ?? '') as string} onChange={(e) => onChange(e.target.value)}>{f.fallback === undefined && <option value="">Choose</option>}{f.options!.map((o) => <option key={o}>{o}</option>)}</Select>
        : f.kind === 'number' ? <Input type="number" step="any" value={given} onChange={(e) => onChange(e.target.value)} placeholder={f.fallback === undefined ? undefined : String(f.fallback)} />
        : f.kind === 'lines' ? <Textarea rows={3} value={((value ?? f.fallback ?? []) as string[]).join('\n')} onChange={(e) => onChange(e.target.value ? e.target.value.split('\n') : [])} />
        : f.kind === 'long' ? <Textarea rows={3} value={given} onChange={(e) => onChange(e.target.value)} />
        : <Input type="text" value={given} onChange={(e) => onChange(e.target.value)} />}
    </Field>
  )
}

function Rows({ f, rows, onChange }: { f: PlainField; rows: Values[]; onChange: (v: Values[]) => void }) {
  return (
    <fieldset className="wf-set">
      <legend>{f.label}</legend>
      {f.help && <span className="field-help">{f.help}</span>}
      {rows.map((r, i) => (
        <div key={(r.id as string) ?? i} className="wf-plain-row" role="group" aria-label={`${f.label} ${i + 1}`}>
          <div className="col"><PlainSettings fields={f.of!} values={r} onChange={(v) => onChange(rows.map((x, j) => (j === i ? v : x)))} /></div>
          <IconButton icon="x" label={`Remove number ${i + 1}`} onClick={() => onChange(rows.filter((_, j) => j !== i))} />
        </div>
      ))}
      <div className="row"><Button size="sm" type="button" icon="plus" onClick={() => onChange([...rows, newRow(f, rows)])}>Add one</Button></div>
    </fieldset>
  )
}
