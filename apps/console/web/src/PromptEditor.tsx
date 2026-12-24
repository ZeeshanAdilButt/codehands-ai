import { useEffect, useState, type ReactNode } from 'react'
import { POST, PUT, getTenant, useGet, when } from './api'
import { TextDiff } from './operate-ui'
import { draftOf, editedText, gapEffect, gapLines, shownPieces, textState, writtenBy, type CustomerText, type Preview, type Shown, type TextMode } from './prompt-view'
import { Button, Chip, Field, Input, Loading, Notice, SegmentedControl, Textarea, confirmDialog, toast } from './ui'
import './customers.css'

export interface Version { id: string; version: number; text: string; note: string | null; createdBy: string | null; createdAt: string; labels: string[] }
export interface PromptData { versions: Version[] }
const at = (k: string) => `/v1/prompts/${encodeURIComponent(k)}`
export const promptLink = (k: string, customer?: string) => `#/prompts/${encodeURIComponent(k)}${customer ? `?for=${encodeURIComponent(customer)}` : ''}`

/** What was typed and not saved, kept while another prompt or customer is looked at. */
const typed = new Map<string, { text: string; mode?: TextMode }>()
function useTyped(name: string) {
  const id = JSON.stringify([getTenant(), name])
  const [, again] = useState(0)
  return [typed.get(id), (v?: { text: string; mode?: TextMode }) => { if (v) typed.set(id, v); else typed.delete(id); again((n) => n + 1) }] as const
}

function useSave(done?: () => void) {
  const [busy, setBusy] = useState(false)
  const run = async (fn: () => Promise<string>) => {
    setBusy(true)
    try {
      toast(await fn())
      done?.()
      return true
    } catch (e) {
      toast((e as Error).message, true)
      return false
    } finally {
      setBusy(false)
    }
  }
  return { busy, run }
}

/**
 * Between a save and the list that has it, the text stays and no button works: else the version before it shows for a
 * moment, and a quick click would make that one live.
 */
function useSaved(versions: { version: number | null }[], arrived: () => void) {
  const [saved, setSaved] = useState<number>()
  const here = saved !== undefined && versions.some((v) => v.version === saved)
  useEffect(() => { if (here) { arrived(); setSaved(undefined) } }, [here])
  return [saved !== undefined, setSaved] as const
}

// ---- the prompt for everyone -----------------------------------------------------------------------------------------

/** The draft text of a prompt. `beside` stands next to the box and gets what is typed, or the version when nothing is. */
export function PromptText({ k, versions, reload, beside }: { k: string; versions: Version[]; reload: () => void; beside?: (ask: { text: string } | { version: number }) => ReactNode }) {
  const [mine, setMine] = useTyped(`prompt ${k}`)
  const [note, setNote] = useState('')
  const { busy: saving, run } = useSave(reload)
  const [waiting, setSaved] = useSaved(versions, setMine)
  const busy = saving || waiting
  const draft = draftOf(versions)!
  const text = mine?.text ?? draft.text
  const dirty = text !== draft.text
  const ask = dirty ? { text } : { version: draft.version }
  const save = () => run(async () => {
    const v = await POST<{ version: number }>(`${at(k)}/versions`, { text, note: note.trim() || 'edited in the console' })
    setSaved(v.version)
    setNote('')
    return `Saved as version ${v.version}. Deploy as draft to run it.`
  })
  const live = async () => {
    const ok = await confirmDialog({ title: `Label version ${draft.version} of ${k} as live?`, body: 'The live label says which text you trust. Deploy as draft takes the draft text, and a deployment keeps the version it froze, so this changes no existing deployment.' + (await stopsWhom(k, { version: draft.version })), confirmLabel: 'Label it live' })
    if (ok) await run(() => PUT(`${at(k)}/labels/live`, { version: draft.version }).then(() => `Version ${draft.version} is labelled live.`))
  }
  return (
    <div className={beside ? 'split' : 'col'}>
      <div className="col">
        <Field label={`Text for everyone, version ${draft.version}`} help="A new version is used once the workflow is deployed again."><Textarea className="mono" rows={beside ? 16 : 12} value={text} onChange={(e) => setMine({ text: e.target.value })} /></Field>
        {dirty && <Field label="What changed" optional><Input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></Field>}
        <div className="row">
          <Button variant="primary" disabled={!dirty || !text.trim()} loading={busy} onClick={save}>Save as a new version</Button>
          {dirty ? <Button disabled={busy} onClick={() => setMine()}>Discard my changes</Button>
            : !draft.labels.includes('live') && <Button disabled={busy} onClick={live}>Label version {draft.version} live</Button>}
        </div>
      </div>
      {beside ? beside(ask) : <NoValue k={k} ask={ask} />}
    </div>
  )
}

interface HistoryRow { id: string; version: number | null; text: string; note: string | null; createdBy: string | null; createdAt: string; marks: ReactNode }
/** Versions, newest first, each with a comparison to `base` and a way back. */
function History({ rows, base, back }: { rows: HistoryRow[]; base?: HistoryRow; back: (r: HistoryRow) => ReactNode }) {
  const [compare, setCompare] = useState<string>()
  return (
    <div className="list pr-history">
      {rows.map((v) => (
        <div key={v.id} className="col">
          <div className="list-item">
            <span className="col" style={{ gap: 2 }}>
              <span className="row"><b>Version {v.version ?? '(no number)'}</b>{v.marks}</span>
              <span className="small muted">{[when(v.createdAt), writtenBy(v.createdBy), v.note].filter(Boolean).join(', ')}</span>
            </span>
            <span className="row">
              <Button size="sm" aria-expanded={compare === v.id} onClick={() => setCompare(compare === v.id ? undefined : v.id)}>{compare === v.id ? 'Hide' : !base || base.id === v.id ? 'Show' : 'Compare'}</Button>
              {back(v)}
            </span>
          </div>
          {compare === v.id && (!base || base.id === v.id ? <pre className="pr-old" tabIndex={0}>{v.text}</pre> : v.text === base.text ? <p className="muted small">Same text as version {base.version}.</p> : (
            <div className="col" style={{ gap: 'var(--s1)' }}>
              <span className="small muted">- only in version {v.version}, + only in version {base.version}</span>
              <TextDiff a={v.text} b={base.text} />
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

export function PromptHistory({ k, versions, reload }: { k: string; versions: Version[]; reload: () => void }) {
  const { busy, run } = useSave(reload)
  const [mine, setMine] = useTyped(`prompt ${k}`)
  const draft = draftOf(versions)!
  const rows = versions.map((v) => ({ ...v, marks: v.labels.map((l) => <Chip key={l} status={l === 'live' ? 'success' : undefined}>{l}</Chip>) }))
  const goBack = async (v: HistoryRow) => {
    const ok = await confirmDialog({
      title: `Go back to version ${v.version} of ${k}?`,
      body: `Its text is saved again as the newest draft, so the versions in between stay in the history.${mine ? ' What you typed and did not save is dropped.' : ''} Deploy as draft to use it in a run.`,
      confirmLabel: 'Go back',
    })
    if (ok) await run(async () => {
      const n = await POST<{ version: number }>(`${at(k)}/versions`, { text: v.text, note: `went back to version ${v.version}` })
      setMine()
      return `The text of version ${v.version} is now the draft, as version ${n.version}.`
    })
  }
  return <History rows={rows} base={rows.find((r) => r.id === draft.id)} back={(v) => v.id !== draft.id && v.text !== draft.text && <Button size="sm" disabled={busy} onClick={() => void goBack(v)}>Go back to this</Button>} />
}

// ---- the text of one customer -----------------------------------------------------------------------------------------

export const customerTextUrl = (k: string, customer: string) => `${at(k)}/customers/${encodeURIComponent(customer)}`

export function CustomerTextEditor({ k, customer, name, own, reload, beside }: { k: string; customer: string; name: string; own?: CustomerText; reload: () => void; beside: (ask: { customerText: { text: string; mode: TextMode } | null } | { customerVersion: number }) => ReactNode }) {
  const [mine, setMine] = useTyped(`customer ${customer} ${k}`)
  const [note, setNote] = useState('')
  const { busy: saving, run } = useSave(reload)
  const [waiting, setSaved] = useSaved(own?.versions ?? [], setMine)
  const busy = saving || waiting
  const from = editedText(own)
  const text = mine?.text ?? from?.text ?? ''
  const mode = mine?.mode ?? from?.mode ?? 'add'
  const dirty = text !== (from?.text ?? '') || mode !== (from?.mode ?? 'add')
  const set = (p: Partial<{ text: string; mode: TextMode }>) => setMine({ text, mode, ...p })

  const save = (live: boolean) => run(async () => {
    const v = await POST<{ version: number }>(`${customerTextUrl(k, customer)}/versions`, { text, mode, note: note.trim() || undefined, live })
    setSaved(v.version)
    setNote('')
    return live ? `Version ${v.version} is live for ${name}.` : `Saved as version ${v.version}, a draft.`
  })
  const reach = `The next run for ${name} uses it, without a deployment. Runs that already started keep theirs.`
  const saveLive = async () => {
    if (await confirmDialog({ title: `Save and make it live for ${name}?`, body: reach, confirmLabel: 'Save and make live' })) await save(true)
  }
  const makeLive = async () => {
    if (await confirmDialog({ title: `Make version ${from!.version} live for ${name}?`, body: reach, confirmLabel: 'Make it live' }))
      await run(() => PUT(`${customerTextUrl(k, customer)}/labels/live`, { version: from!.version }).then(() => `Version ${from!.version} is live for ${name}.`))
  }
  const stop = async () => {
    if (await confirmDialog({ title: `Stop using the text of ${name}?`, body: `From the next run on, ${name} gets the prompt for everyone. The versions stay, and you can make one live again.${await stopsThem(k, { customer, customerText: null })}`, confirmLabel: 'Stop using it' }))
      await run(() => PUT(`${customerTextUrl(k, customer)}/labels/live`, { version: null }).then(() => `${name} gets the prompt for everyone.`))
  }
  return (
    <div className="split">
      <div className="col">
        <SegmentedControl<TextMode> label={`How the text of ${name} is used`} value={mode} onChange={(m) => set({ mode: m })} options={[{ id: 'add', label: 'Add to the prompt' }, { id: 'replace', label: 'Use instead of the prompt' }]} />
        <Field label={own ? `Text for ${name}, ${textState(own)}` : `Text for ${name}`} help={<>Write {'{{customer.tone}}'} to put in a value of the customer.</>}>
          <Textarea className="mono" rows={mode === 'replace' ? 16 : 10} value={text} onChange={(e) => set({ text: e.target.value })} />
        </Field>
        {dirty && <Field label="What changed" optional><Input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></Field>}
        <div className="row">
          {dirty || !from ? (
            <>
              <Button variant="primary" loading={busy} disabled={!dirty || !text.trim()} onClick={() => save(false)}>Save as a draft</Button>
              <Button disabled={busy || !dirty || !text.trim()} onClick={saveLive}>Save and make live</Button>
              {mine && <Button variant="quiet" disabled={busy} onClick={() => setMine()}>Discard</Button>}
            </>
          ) : from.draft && from.version !== null && <Button variant="primary" loading={busy} onClick={makeLive}>Make version {from.version} live</Button>}
          {!dirty && own?.versions.some((v) => v.live) && <Button disabled={busy} onClick={stop}>Stop using their text</Button>}
        </div>
      </div>
      {beside(!dirty && from && from.version !== null ? { customerVersion: from.version } : { customerText: text.trim() ? { text, mode } : null })}
    </div>
  )
}

export function CustomerTextHistory({ k, customer, name, own, reload }: { k: string; customer: string; name: string; own: CustomerText; reload: () => void }) {
  const { busy, run } = useSave(reload)
  const rows = own.versions.map((v) => ({ ...v, marks: <>{v.live && <Chip status="success">live</Chip>}{v.draft && <Chip>draft</Chip>}{v.mode === 'replace' && <Chip>instead of the prompt</Chip>}</> }))
  const goBack = async (v: HistoryRow) => {
    if (await confirmDialog({ title: `Make version ${v.version} live for ${name}?`, body: `The next run for ${name} uses it. Runs that already started keep theirs.${await stopsThem(k, { customer, customerVersion: v.version })}`, confirmLabel: 'Make it live' }))
      await run(() => PUT(`${customerTextUrl(k, customer)}/labels/live`, { version: v.version }).then(() => `Version ${v.version} is live for ${name}.`))
  }
  const current = own.versions.find((v) => v.live) ?? editedText(own)
  return <History rows={rows} base={rows.find((r) => r.id === current?.id)} back={(v) => v.version !== null && !own.versions.find((x) => x.id === v.id)!.live && <Button size="sm" disabled={busy} onClick={() => void goBack(v)}>Make live</Button>} />
}

// ---- what the model sees ----------------------------------------------------------------------------------------------

const PIECE_TITLE: Record<Shown['from'], (n?: string) => string | undefined> = {
  text: () => undefined,
  box: () => 'The step fills this in from the message',
  value: (n) => `The customer's value "${n}"`,
  default: (n) => `What to use without a value "${n}"`,
  missing: (n) => `There is no value "${n}"`,
}

const askFor = (k: string, ask: object) => POST<Preview>(`${at(k)}/preview`, ask).catch(() => undefined)
/** For a question before something goes live: what is missing, or nothing. */
async function stopsThem(k: string, ask: object): Promise<string> {
  const v = await askFor(k, ask)
  return v?.missing.length ? ` There is no value for ${v.missing.join(', ')}. ${gapEffect(v.stops)}` : ''
}
async function stopsWhom(k: string, ask: object): Promise<string> {
  const v = await askFor(k, ask)
  const lines = v ? gapLines(v.gaps) : []
  return lines.length ? ` No value for ${lines.join('; ')}. ${gapEffect(stopsAny(v!))}` : ''
}
const stopsAny = (v: Preview) => v.gaps.customers.some((c) => c.stops) || !!v.gaps.nobody?.stops

/** Who has no value for a name the prompt uses, before it goes live. */
function Gaps({ view }: { view: Preview }) {
  const lines = gapLines(view.gaps)
  if (!lines.length) return null
  return (
    <Notice tone="warn">
      <b>No value for</b>
      <ul className="pr-gaps">{lines.map((l) => <li key={l}>{l}</li>)}</ul>
      {gapEffect(stopsAny(view))} To go on without one, write what to use instead: {`{{customer.${lines[0]!.split(':')[0]}|...}}`}
    </Notice>
  )
}
/** The same where there is no room for the preview. */
function NoValue({ k, ask }: { k: string; ask: object }) {
  const { view } = usePreview(k, ask)
  return view ? <Gaps view={view} /> : null
}

/** Asks for the preview, and again shortly after a change. */
function usePreview(k: string, ask: object) {
  const [view, setView] = useState<Preview>()
  const [error, setError] = useState<string>()
  const body = JSON.stringify(ask)
  useEffect(() => {
    let current = true
    const t = setTimeout(() => {
      POST<Preview>(`${at(k)}/preview`, JSON.parse(body)).then((v) => { if (current) { setView(v); setError(undefined) } }, (e) => { if (current) setError((e as Error).message) })
    }, view ? 250 : 0)
    return () => { current = false; clearTimeout(t) }
  }, [k, body])
  return { view, error }
}

/** The prompt as the model gets it, each part marked by where it comes from. `everyone`: say which customers lack a value. */
export function ModelView({ k, ask, head, everyone }: { k: string; ask: object; head?: ReactNode; everyone?: boolean }) {
  const { view, error } = usePreview(k, ask)
  const name = view?.customerName ?? view?.customer
  const title = (p: Preview['parts'][number]) => (p.source === 'memory' ? 'Memory' : p.source === 'customer' ? `Text for ${name}${p.version === null ? '' : `, version ${p.version}`}` : `Prompt${p.version === null ? '' : `, version ${p.version}`}`)
  return (
    <section className="pr-view" aria-label="What the model sees">
      <header className="row"><h3>What the model sees</h3>{head}</header>
      {error && <Notice tone="warn">{error}</Notice>}
      {!view ? !error && <Loading what="the preview" /> : (
        <>
          {everyone ? <Gaps view={view} /> : view.missing.length > 0 && <Notice tone="warn">{name} has no value for {view.missing.join(', ')}. {gapEffect(view.stops)}</Notice>}
          {view.parts.map((p, i) => (
            <div key={i} className="pr-part" data-source={p.source}>
              <span className="pr-source">{title(p)}</span>
              <p>{shownPieces(p.pieces).map((x, n) => (x.from === 'text' ? x.text : <mark key={n} data-from={x.from} title={PIECE_TITLE[x.from](x.name)}>{x.text}</mark>))}</p>
            </div>
          ))}
        </>
      )}
    </section>
  )
}

// ---- in the drawer of a box -------------------------------------------------------------------------------------------

/** One prompt in a narrow place: its text, its versions, and the way to the Prompts screen for customers and the preview. */
export function PromptEditor({ k }: { k: string }) {
  const p = useGet<PromptData>(at(k))
  const texts = useGet<CustomerText[]>(`${at(k)}/customers`)
  if (p.error && !p.data) return <Notice tone="warn">{p.error}</Notice>
  if (!p.data) return <Loading what="the prompt" />
  const versions = p.data.versions
  if (!versions.length) return <Notice tone="warn">The prompt <code>{k}</code> has no text yet. Deploy the client folder to add its first version.</Notice>
  const used = (texts.data ?? []).filter((t) => t.live !== null || t.draft !== null)
  return (
    <div className="col">
      <div className="row" style={{ justifyContent: 'space-between' }}><h3>{k}</h3><a className="small" href={promptLink(k)}>Open in Prompts</a></div>
      <PromptText k={k} versions={versions} reload={p.reload} />
      <details>
        <summary><b>Version history</b> <span className="small muted">({versions.length})</span></summary>
        <PromptHistory k={k} versions={versions} reload={p.reload} />
      </details>
      {used.length > 0 && <p className="small">Customers with their own text: {used.map((t, i) => <span key={t.customer}>{i > 0 && ', '}<a href={promptLink(k, t.customer)}>{t.name ?? t.customer}</a></span>)}</p>}
    </div>
  )
}
