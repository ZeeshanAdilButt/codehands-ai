import { useEffect, useRef, useState } from 'react'
import { ApiError, PATCH, POST } from '../api'
import { Button, Dialog, Field, Input, Select, Textarea, toast } from '../ui'
import { Code, plural } from '../operate-ui'

/** Add, edit and import test cases. The server checks everything; what it refuses is listed in the dialog. */

export interface Case { id: string; name: string; sourceRunId: string | null; input: unknown; expected: unknown; tags: string[]; createdAt: string }

const problemsOf = (e: unknown): string[] => (e instanceof ApiError && Array.isArray(e.body?.errors) ? e.body.errors : [(e as Error).message])
const pretty = (v: unknown) => JSON.stringify(v, null, 2)
const words = (s: string) => s.split(',').map((t) => t.trim()).filter(Boolean)
const parse = (s: string): { value?: unknown; error?: string } => {
  if (!s.trim()) return { error: 'Write the JSON here.' }
  try {
    return { value: JSON.parse(s) }
  } catch (e) {
    return { error: `This is not valid JSON: ${(e as Error).message}` }
  }
}

function Problems({ list }: { list: string[] }) {
  // the button that was pressed is disabled while the server answers, which drops the focus out of the dialog
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => { box.current?.focus() }, [list])
  if (!list.length) return null
  return (
    <div className="notice bad" role="alert" tabIndex={-1} ref={box}>
      <ul className="notice-body" style={{ margin: 0, paddingLeft: 'var(--s4)', maxHeight: 180, overflow: 'auto' }}>{list.map((p, i) => <li key={i}>{p}</li>)}</ul>
    </div>
  )
}

/** With `edit`, changes a case. Without it, writes a new one; `sample` (an existing case) shows the shape to follow. */
export function CaseForm({ workflow, edit, sample, onSaved, onClose }: { workflow: string; edit?: Case; sample?: Case; onSaved: () => void; onClose: () => void }) {
  const [name, setName] = useState(edit?.name ?? '')
  const [input, setInput] = useState('')
  const [expected, setExpected] = useState(edit ? pretty(edit.expected) : '')
  const [tags, setTags] = useState(edit?.tags.join(', ') ?? '')
  const [shown, setShown] = useState<{ input?: string; expected?: string }>({})
  const [problems, setProblems] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const expectedChanged = !!edit && expected !== pretty(edit.expected)

  const save = async () => {
    const i = edit ? undefined : parse(input)
    const x = !edit || expectedChanged ? parse(expected) : undefined
    setShown({ input: i?.error, expected: x?.error })
    setProblems([])
    if (i?.error || x?.error) return
    setBusy(true)
    try {
      if (edit) await PATCH(`/v1/tests/${edit.id}`, { name, tags: words(tags), ...(x ? { expected: x.value } : {}) })
      else await POST(`/v1/workflows/${workflow}/tests`, { name, input: i!.value, expected: x!.value, tags: words(tags) })
      toast(edit ? 'Test case saved.' : 'Test case added.')
      onSaved()
      onClose()
    } catch (e) {
      setProblems(problemsOf(e))
      setBusy(false)
    }
  }

  return (
    <Dialog as="form" onSubmit={() => void save()} busy={busy} onClose={onClose} title={edit ? 'Edit the test case' : 'Add a test case'}
      description={edit ? undefined : 'Write what goes in and what should come out. A case written here has no recorded run: it can only check steps that need no outside system or person.'}
      footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button type="submit" variant="primary" loading={busy} disabled={!name.trim()}>{edit ? 'Save' : 'Add the case'}</Button></>}>
      <div className="col" style={{ gap: 'var(--s3)' }}>
        <Field label="Name"><Input value={name} autoFocus onChange={(e) => setName(e.target.value)} /></Field>
        {edit ? <Code value={edit.input ?? null} label="Input (cannot be changed)" max={140} /> : (
          <Field label="Input (JSON)" help="What the workflow receives." error={shown.input}>
            <Textarea className="mono" rows={5} spellCheck={false} value={input} placeholder={sample ? pretty(sample.input) : '{ "text": "..." }'} onChange={(e) => setInput(e.target.value)} />
          </Field>
        )}
        <Field label="Expected output (JSON)" help={'Step by step, under "nodes". Only the fields you write are checked.'} error={shown.expected}>
          <Textarea className="mono" rows={8} spellCheck={false} value={expected} placeholder={sample ? pretty(sample.expected) : '{ "nodes": { "box_name": { "field": "value" } } }'} onChange={(e) => setExpected(e.target.value)} />
        </Field>
        <Field label="Tags" optional help="Separate them with commas."><Input value={tags} onChange={(e) => setTags(e.target.value)} /></Field>
        {expectedChanged && <p className="small muted" role="status">Saving a new expected output removes this case's earlier results. Score the deployments again afterwards.</p>}
        <Problems list={problems} />
      </div>
    </Dialog>
  )
}

export function ImportCases({ workflow, onSaved, onClose }: { workflow: string; onSaved: () => void; onClose: () => void }) {
  const [format, setFormat] = useState<'json' | 'csv'>('csv')
  const [text, setText] = useState('')
  const [problems, setProblems] = useState<string[]>([])
  const [busy, setBusy] = useState(false)

  const read = async (file?: File) => {
    if (!file) return
    setProblems([])
    setFormat(/\.json$/i.test(file.name) ? 'json' : 'csv')
    setText(await file.text())
  }
  const run = async () => {
    setBusy(true)
    setProblems([])
    try {
      const r = await POST<{ imported: number }>(`/v1/workflows/${workflow}/tests/import`, { format, text })
      toast(`Imported ${plural(r.imported, 'test case')}.`)
      onSaved()
      onClose()
    } catch (e) {
      setProblems(problemsOf(e))
      setBusy(false)
    }
  }

  return (
    <Dialog as="form" onSubmit={() => void run()} busy={busy} onClose={onClose} title="Import test cases"
      description="Every case in the file is added, or none of them when a row has a problem."
      footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button type="submit" variant="primary" loading={busy} disabled={!text.trim()}>Import</Button></>}>
      <div className="col" style={{ gap: 'var(--s3)' }}>
        <Field label="File (CSV or JSON)" help="Up to 10,000 cases and 10,000,000 characters. Split a larger file."><input type="file" accept=".csv,.json,text/csv,application/json" onChange={(e) => void read(e.target.files?.[0])} /></Field>
        <Field label="Format"><Select value={format} onChange={(e) => setFormat(e.target.value as 'json' | 'csv')}><option value="csv">CSV</option><option value="json">JSON</option></Select></Field>
        <Field label="Contents" help={format === 'csv' ? 'The first line is name,input,expected,tags. The input and expected cells hold JSON; separate tags with semicolons.' : 'A list such as [{ "name": "...", "input": {...}, "expected": { "nodes": {...} }, "tags": [] }].'}>
          <Textarea className="mono" rows={8} spellCheck={false} value={text} onChange={(e) => { setText(e.target.value); setProblems([]) }} />
        </Field>
        <Problems list={problems} />
      </div>
    </Dialog>
  )
}
