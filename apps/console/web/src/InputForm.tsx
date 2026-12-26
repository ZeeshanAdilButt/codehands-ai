import { useEffect, useState } from 'react'
import { ATTACH_ACCEPT, ATTACH_MAX, asAttachment } from './attach'
import { labelOf } from './readable-value'
import { toast } from './ui'

export type Input = Record<string, unknown>
/** What the record writes in place of a private value. */
const HIDDEN = /\[REDACTED_[A-Z_]+\]/

const LONG = /^(body|text|message|content|description|notes?)$/i
/** The input as fields. A list or a group of fields is edited as JSON. */
export function InputForm({ value, onChange, onBad, fresh }: { value: Input; onChange: (v: Input) => void; onBad: (fields: string[]) => void; fresh: boolean }) {
  const [draft, setDraft] = useState<Input>(value)
  const [json, setJson] = useState<Record<string, string>>({})
  const [whole, setWhole] = useState('{\n}')
  useEffect(() => { if (fresh) { setDraft(value); setJson({}) } }, [fresh])
  const set = (next: Input) => { setDraft(next); onChange(next) }
  const keys = Object.keys(value)
  if (!keys.length) return (
    <label className="field">As JSON<textarea className="mono" rows={7} value={whole} onChange={(e) => {
      setWhole(e.target.value)
      try { const v = JSON.parse(e.target.value); if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object'); onBad([]); onChange(v) } catch { onBad(['JSON']) }
    }} /></label>
  )
  const typeJson = (k: string, text: string) => {
    const next = { ...json, [k]: text }
    setJson(next)
    const bad = Object.keys(next).filter((x) => { try { JSON.parse(next[x]!); return false } catch { return true } })
    onBad(bad.map(labelOf))
    if (!bad.includes(k)) set({ ...draft, [k]: JSON.parse(text) })
  }
  const attach = async (k: string, file: File) => {
    if (file.size > ATTACH_MAX) return toast(`${file.name} is larger than 5 MB.`, true)
    const a = asAttachment(file.name, new Uint8Array(await file.arrayBuffer()))
    if (!a) return toast('Only PDF, Word, Excel, text, CSV and HTML files can be added here.', true)
    typeJson(k, JSON.stringify([...(draft[k] as unknown[]), a], null, 2))
  }
  return (
    <div className="col" style={{ gap: 'var(--s2)' }}>
      {keys.map((k) => {
        const v = draft[k]
        if (typeof v === 'boolean') return <label key={k} className="row small"><input type="checkbox" checked={v} onChange={(e) => set({ ...draft, [k]: e.target.checked })} />{labelOf(k)}</label>
        if (typeof value[k] === 'number') return <label key={k} className="field">{labelOf(k)}<input type="number" step="any" value={typeof v === 'number' ? v : ''} onChange={(e) => set({ ...draft, [k]: e.target.value === '' ? null : Number(e.target.value) })} /></label>
        if (typeof value[k] === 'string') {
          const s = String(v ?? '')
          const long = LONG.test(k) || String(value[k]).length > 70 || String(value[k]).includes('\n')
          return <label key={k} className="field">{labelOf(k)}{long ? <textarea rows={Math.min(14, Math.max(4, s.split('\n').length + 1))} value={s} onChange={(e) => set({ ...draft, [k]: e.target.value })} /> : <input type="text" value={s} onChange={(e) => set({ ...draft, [k]: e.target.value })} />}</label>
        }
        return (
          <div key={k}>
            <details className="pl-json"><summary>{labelOf(k)}{Array.isArray(v) ? ` (${v.length})` : ''}</summary><textarea className="mono" aria-label={labelOf(k)} rows={8} value={json[k] ?? JSON.stringify(v, null, 2)} onChange={(e) => typeJson(k, e.target.value)} /></details>
            {k === 'attachments' && Array.isArray(v) && <label className="field">{v.length ? `Attached: ${(v as { filename?: string }[]).map((x, i) => x?.filename ?? `file ${i + 1}`).join(', ')}. Add another file` : 'Add a file (PDF, Word, Excel, text, CSV or HTML)'}<input type="file" accept={ATTACH_ACCEPT} onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void attach(k, file) }} /></label>}
          </div>
        )
      })}
      {HIDDEN.test(JSON.stringify(draft)) && <p className="small muted">A mark such as [REDACTED_EMAIL] stands for a hidden value. Leave it as it is and the run gets the real one.</p>}
    </div>
  )
}
