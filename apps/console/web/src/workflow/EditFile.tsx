import { useState } from 'react'
import { ApiError, PUT } from '../api'
import { readDraft, writeDraft } from '../session-draft'
import { Button, Chip, Notice, Textarea, toast } from '../ui'

export interface Saved {
  path: string
  hash: string
  checks: { name: string; status: string; detail: string }[]
  /** Own steps that could not be loaded any more. */
  failed: string[]
  check: { ok: boolean; errors: { text: string }[] }
}
const EMPTY = { text: '', hash: '' }
export const draftKey = (where: string, path: string) => `code-edit:${where}:${path}`
export const hasDraft = (key: string) => !!readDraft(key, EMPTY).hash

/** What the checks say after a save. Good news is one line; what failed is said in full. */
export function SaveResult({ saved }: { saved: Saved }) {
  const failed = saved.checks.filter((c) => c.status === 'fail')
  const bad = failed.length > 0 || saved.failed.length > 0 || !saved.check.ok
  if (!bad) return <Notice tone="good"><b>Saved.</b> {saved.checks.length > 0 ? 'The checks passed. ' : ''}Deploy to use it.</Notice>
  return (
    <Notice tone="bad"><b>Saved, but something is not right yet.</b>
      <ul className="wf-problems">
        {failed.map((c, i) => <li key={i}><Chip status="danger">{c.name}</Chip> <span className="wf-detail">{c.detail}</span></li>)}
        {!failed.length && saved.failed.map((f, i) => <li key={i} className="wf-detail">{f}</li>)}
        {saved.check.errors.map((e, i) => <li key={`e${i}`}>{e.text}</li>)}
      </ul>
    </Notice>
  )
}

/** Editing one file. What is typed is kept for this browser tab, so looking at another file or tab does not lose it. */
export function EditFile({ client, where, path, content, hash, onDone }: { client: string; where: string; path: string; content: string; hash: string; onDone: (s?: Saved) => void }) {
  const key = draftKey(where, path)
  const [draft, setDraft] = useState(() => { const d = readDraft(key, EMPTY); return d.hash ? d : { text: content.replace(/\r\n/g, '\n'), hash } })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const keep = (d: typeof EMPTY) => { setDraft(d); writeDraft(key, d) }
  const leave = (s?: Saved) => { writeDraft(key, EMPTY); onDone(s) }
  const moved = draft.hash !== hash
  const save = async () => {
    setBusy(true)
    setError(undefined)
    try {
      const s = await PUT<Saved>(`/api/clients/${encodeURIComponent(client)}/file`, { path, content: draft.text, hash: draft.hash })
      toast('Saved.')
      leave(s)
    } catch (e) {
      // the page reads the file again within seconds and then offers the choice below
      setError(e instanceof ApiError && e.body?.changed ? undefined : (e as Error).message)
      setBusy(false)
    }
  }
  return (
    <div className="wf-edit">
      {moved && (
        <Notice tone="warn" action={<span className="row"><Button size="sm" onClick={() => leave()}>Use the file</Button><Button size="sm" onClick={() => keep({ ...draft, hash })}>Keep mine</Button></span>}>
          This file was changed outside this page while you were editing.
        </Notice>
      )}
      {error && <Notice tone="bad">{error}</Notice>}
      <Textarea className="wf-editor" wrap={path.endsWith('.md') ? 'soft' : 'off'} spellCheck={path.endsWith('.md')} value={draft.text} onChange={(e) => keep({ ...draft, text: e.target.value })} aria-label={path} autoFocus />
      <div className="row wf-save">
        <Button variant="primary" loading={busy} disabled={busy || moved || draft.text === content.replace(/\r\n/g, '\n')} onClick={() => void save()}>{busy ? 'Saving and checking' : 'Save'}</Button>
        <Button disabled={busy} onClick={() => leave()}>Cancel</Button>
      </div>
    </div>
  )
}
