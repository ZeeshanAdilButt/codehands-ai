import { useState } from 'react'
import { POST } from '../api'
import { Button, Dialog, Field, Input, Textarea, toast } from '../ui'

/** What a test case expects, in words: the plain sentence, the status, the boxes in order and the checked outputs. */
export function Expected({ expect: e }: { expect: any }) {
  if (e === undefined || e === null) return null
  if (typeof e !== 'object' || Array.isArray(e)) return <div className="small muted">{typeof e === 'string' ? e : JSON.stringify(e)}</div>
  const { status, text, path, outputs, ...rest } = e
  const show = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v))
  const checks = Object.entries({ ...(outputs && typeof outputs === 'object' ? outputs : {}), ...rest })
  return (
    <div className="small muted">
      {text && <div>{show(text)}</div>}
      {status && <div>Ends: {show(status)}</div>}
      {path && <div>Path: {Array.isArray(path) ? path.join(' → ') : show(path)}</div>}
      {checks.length > 0 && <div>Checks: {checks.map(([k, v]) => `${k} = ${show(v)}`).join(', ')}</div>}
    </div>
  )
}

export function AddCaseDialog({ name, onClose, onSaved }: { name: string; onClose: () => void; onSaved: () => void }) {
  const [caseName, setCaseName] = useState('')
  const [inputJson, setInputJson] = useState('{\n  "subject": "",\n  "body": ""\n}')
  const [expectText, setExpectText] = useState('finished')
  const [busy, setBusy] = useState(false)
  const save = async () => {
    let input: Record<string, unknown>
    try {
      const parsed = JSON.parse(inputJson)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return toast('Input must be a JSON object.', true)
      input = parsed as Record<string, unknown>
    } catch (e) {
      return toast(`Invalid input JSON: ${(e as Error).message}`, true)
    }
    setBusy(true)
    try {
      const r = await POST<{ replaced: boolean }>(`/api/clients/${name}/cases`, { name: caseName.trim(), input, ...(expectText.trim() ? { expect: expectText.trim() } : {}) })
      toast(r.replaced ? 'Test case updated in tests/cases.yaml.' : 'Test case added to tests/cases.yaml.')
      onSaved()
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog title="Add test case" description="Saves a sample input to tests/cases.yaml so you can run and verify determinism." onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={!caseName.trim()} onClick={save}>Save test case</Button></>}>
      <div className="col">
        <Field label="Case name"><Input type="text" value={caseName} onChange={(e) => setCaseName(e.target.value)} placeholder="Clean order email" /></Field>
        <Field label="Expected outcome" help="e.g. finished, waiting, or a short description."><Input type="text" value={expectText} onChange={(e) => setExpectText(e.target.value)} /></Field>
        <Field label="Trigger input (JSON)"><Textarea className="mono" rows={7} value={inputJson} onChange={(e) => setInputJson(e.target.value)} spellCheck={false} /></Field>
      </div>
    </Dialog>
  )
}
