import { useState } from 'react'
import { POST, PUT, useGet, when } from './api'
import { TextDiff } from './operate-ui'
import { activeLayers, draftOf, writtenBy } from './prompt-view'
import { Button, Chip, Field, Input, Loading, Notice, Textarea, confirmDialog, toast } from './ui'

interface Version { id: string; version: number; text: string; note: string | null; createdBy: string | null; createdAt: string; labels: string[] }
interface Layer { id: string; customer: string; text: string; active: boolean }

/** One prompt: its draft text, every version with a comparison and a way back, and the extra text per customer. */
export function PromptEditor({ k, onSaved }: { k: string; /** For a page that shows numbers about the prompt and must reload them. */ onSaved?: () => void }) {
  const p = useGet<{ versions: Version[]; layers: Layer[] }>(`/v1/prompts/${encodeURIComponent(k)}`)
  const [text, setText] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [compare, setCompare] = useState<string>()
  if (p.error && !p.data) return <Notice tone="warn">{p.error}</Notice>
  if (!p.data) return <Loading what="the prompt" />
  const versions = p.data.versions
  const draft = draftOf(versions)
  if (!draft) return <Notice tone="warn">The prompt <code>{k}</code> has no text yet. Deploy the client folder to add its first version.</Notice>
  const shown = text ?? draft.text
  const dirty = shown !== draft.text

  const add = async (body: string, note: string, done: (version: number) => string) => {
    setBusy(true)
    try {
      const v = await POST<{ version: number }>(`/v1/prompts/${encodeURIComponent(k)}/versions`, { text: body, note })
      setText(body)
      toast(done(v.version))
      p.reload()
      onSaved?.()
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }
  const goBack = async (v: Version) => {
    const ok = await confirmDialog({
      title: `Go back to version ${v.version} of ${k}?`,
      body: `Its text is saved again as the newest draft, so the versions in between stay in the history.${dirty ? ' What you typed in the box and did not save is dropped.' : ''} Deploy as draft to use it in a run.`,
      confirmLabel: 'Go back',
    })
    if (ok) await add(v.text, `went back to version ${v.version}`, (n) => `The text of version ${v.version} is now the draft, as version ${n}.`)
  }
  const live = async () => {
    const ok = await confirmDialog({ title: `Label version ${draft.version} of ${k} as live?`, body: 'The live label says which text you trust. Deploy as draft takes the draft text, and a deployment keeps the version it froze, so this changes no existing deployment.', confirmLabel: 'Label it live' })
    if (!ok) return
    await PUT(`/v1/prompts/${encodeURIComponent(k)}/labels/live`, { version: draft.version }).then(() => (toast(`Version ${draft.version} is labelled live.`), p.reload(), onSaved?.()), (e) => toast((e as Error).message, true))
  }

  return (
    <div className="col">
      <div className="row" style={{ justifyContent: 'space-between' }}><h3>{k}</h3><span className="small muted">draft is version {draft.version}</span></div>
      <Field label="Prompt text" help="Saving makes a new draft version. Deploy as draft on the client folder to run it. Runs already started keep the version they began with."><Textarea className="mono" rows={12} value={shown} onChange={(e) => setText(e.target.value)} /></Field>
      <div className="row">
        <Button variant="primary" disabled={!dirty || !shown.trim()} loading={busy} onClick={() => add(shown, 'edited in the console', (n) => `Saved as version ${n}. Deploy as draft to run it.`)}>Save as a new version</Button>
        <Button disabled={busy || !dirty} onClick={() => setText(undefined)}>Discard my changes</Button>
        <Button disabled={busy || dirty || draft.labels.includes('live')} onClick={live}>Label version {draft.version} live</Button>
      </div>

      <details>
        <summary><b>Version history</b> <span className="small muted">({versions.length})</span></summary>
        <div className="list">
          {versions.map((v) => (
            <div key={v.id} className="col" style={{ gap: 'var(--s1)' }}>
              <div className="list-item">
                <span className="col" style={{ gap: 0 }}>
                  <span><b>v{v.version}</b> <span className="row" style={{ display: 'inline-flex', gap: 4 }}>{v.labels.map((l) => <Chip key={l} status={l === 'live' ? 'success' : undefined}>{l}</Chip>)}</span></span>
                  <span className="small muted">{[when(v.createdAt), writtenBy(v.createdBy), v.note].filter(Boolean).join(' · ')}</span>
                </span>
                {v.id !== draft.id && (
                  <span className="row">
                    <Button size="sm" aria-expanded={compare === v.id} onClick={() => setCompare(compare === v.id ? undefined : v.id)}>{compare === v.id ? 'Hide' : 'Compare'}</Button>
                    <Button size="sm" disabled={busy || v.text === draft.text} title={v.text === draft.text ? 'The draft already has this text' : undefined} onClick={() => void goBack(v)}>Go back to this</Button>
                  </span>
                )}
              </div>
              {compare === v.id && v.id !== draft.id && (v.text === draft.text ? <p className="muted small">Same text as the draft (version {draft.version}).</p> : (
                <div className="col" style={{ gap: 'var(--s1)' }}>
                  <span className="small muted">From version {v.version} to the draft (version {draft.version}): - only in version {v.version}, + only in the draft.</span>
                  <TextDiff a={v.text} b={draft.text} />
                </div>
              ))}
            </div>
          ))}
        </div>
      </details>

      <CustomerTexts k={k} layers={activeLayers(p.data.layers)} reload={p.reload} />
    </div>
  )
}

/** Extra instructions for one customer. They are read when a run calls the model, so they are not part of a deployment. */
function CustomerTexts({ k, layers, reload }: { k: string; layers: Layer[]; reload: () => void }) {
  // the customer names recent runs carried, to pick from: a text only applies when the name matches exactly
  const seen = useGet<{ customers: { value: string }[] }>('/v1/runs?limit=1')
  const [editing, setEditing] = useState<{ customer: string; text: string; isNew: boolean }>()
  const [busy, setBusy] = useState(false)
  const name = editing?.customer.trim() ?? ''
  const replaces = !!editing?.isNew && layers.some((l) => l.customer === name)
  const listId = `customers-${k}`

  const save = async () => {
    if (!editing) return
    const ok = await confirmDialog({ title: `Use this text for ${name}?`, body: `It is added to ${k} from the next model call of every run for this customer, live runs included. No deployment is needed.`, confirmLabel: 'Use it' })
    if (!ok) return
    setBusy(true)
    try {
      await PUT(`/v1/prompts/${encodeURIComponent(k)}/layers/${encodeURIComponent(name)}`, { text: editing.text.trim() })
      toast(`Saved the text for ${name}.`)
      setEditing(undefined)
      reload()
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="col">
      <h3>Extra text for one customer</h3>
      <span className="small muted">Added after the prompt when a run is for that customer. It applies at once, also to live runs, and is not part of a version or a deployment. Only a run started with a customer name gets it: a webhook that sends x-customer, or the API with a customer. Email, Slack and Run a test do not set one.</span>
      {layers.length === 0 ? <p className="muted small">No customer has extra text for this prompt.</p> : (
        <div className="list">
          {layers.map((l) => (
            <div key={l.id} className="list-item">
              <span className="col" style={{ gap: 0, minWidth: 0 }}><b>{l.customer}</b><span className="small muted" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{l.text}</span></span>
              <Button size="sm" disabled={busy} onClick={() => setEditing({ customer: l.customer, text: l.text, isNew: false })}>Edit</Button>
            </div>
          ))}
        </div>
      )}
      {!editing ? <div className="row"><Button size="sm" icon="plus" onClick={() => setEditing({ customer: '', text: '', isNew: true })}>Add text for a customer</Button></div> : (
        <div className="col">
          {editing.isNew && (
            <Field label="Customer" help="Exactly as runs name the customer."><Input list={listId} value={editing.customer} onChange={(e) => setEditing({ ...editing, customer: e.target.value })} /></Field>
          )}
          {editing.isNew && <datalist id={listId}>{(seen.data?.customers ?? []).map((c) => <option key={c.value} value={c.value} />)}</datalist>}
          {replaces && <Notice tone="warn">{name} already has a text for this prompt. Saving replaces it.</Notice>}
          <Field label={editing.isNew ? 'Extra text' : `Extra text for ${editing.customer}`}><Textarea className="mono" rows={5} value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} /></Field>
          <div className="row">
            <Button variant="primary" size="sm" loading={busy} disabled={!name || !editing.text.trim()} onClick={save}>Save</Button>
            <Button size="sm" disabled={busy} onClick={() => setEditing(undefined)}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  )
}
