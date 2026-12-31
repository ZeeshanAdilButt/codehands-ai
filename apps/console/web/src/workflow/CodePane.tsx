import { memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import { POST, getTenant, useGet } from '../api'
import { browserShell } from '../browser-shell'
import { CopyButton } from '../operate-ui'
import { Button, Icon, InlineError, KindIcon, Loading, Notice, SegmentedControl, Skeleton, toast, usePersisted } from '../ui'
import { EditFile, SaveResult, draftKey, hasDraft, type Saved } from './EditFile'
import { byUse, fileName, fileOfStep, firstFile, folderRows, platformFile, platformUse, shortName, sizeText, type FolderView, type WorkflowFile } from './files'
import { highlight, langOf } from './highlight'
import './workflow.css'

type Program = 'folder' | 'editor' | 'claude' | 'codex'
const PROGRAMS: { id: Program; label: string; said: string; missing: string }[] = [
  { id: 'editor', label: 'VS Code', said: 'Opening VS Code.', missing: 'VS Code was not found on this computer' },
  { id: 'folder', label: 'Folder', said: 'Opening the folder.', missing: '' },
  { id: 'claude', label: 'Claude Code', said: 'Opening Claude Code in a terminal.', missing: 'Claude Code was not found on this computer' },
  { id: 'codex', label: 'Codex', said: 'Opening Codex in a terminal.', missing: 'Codex was not found on this computer' },
]

const openWith = (name: string, program: Program, path?: string) =>
  POST(`/api/clients/${encodeURIComponent(name)}/open`, { program, ...(path ? { path } : {}) }).then(
    () => toast(PROGRAMS.find((p) => p.id === program)!.said),
    (e) => toast((e as Error).message, true),
  )

/** Where the files are on this computer, and the programs that open them. */
function Where({ view, actions }: { view: FolderView; actions?: ReactNode }) {
  const [busy, setBusy] = useState<Program>()
  return (
    <div className="wf-where">
      {!browserShell() && <><span className="wf-path"><Icon name="folder" size={16} /><code title={view.folder}>{view.folder}</code></span>
      <CopyButton text={view.folder} label="Copy path" /></>}
      {view.open && (
        <span className="wf-open" role="group" aria-label="Open the folder in">
          <span className="small muted" aria-hidden="true">Open in</span>
          {PROGRAMS.map((p) => (
            <Button key={p.id} size="sm" loading={busy === p.id} disabled={!view.open![p.id]} title={view.open![p.id] ? undefined : p.missing}
              onClick={() => { setBusy(p.id); void openWith(view.name, p.id).finally(() => setBusy(undefined)) }}>{p.label}</Button>
          ))}
        </span>
      )}
      {actions}
      <span className="small muted wf-idea">What you change on the screen is written to these files. They are yours.{browserShell() && ' They are stored in this browser.'}</span>
    </div>
  )
}

/** What differs from the deployed version: the paths, and which version that is. */
interface Changes { since: 'live' | 'draft' | null; files: Record<string, 'changed' | 'new'> }
const markText = (c: Changes | undefined, path: string) => {
  const how = c?.files[path]
  return how && c?.since ? (how === 'new' ? `Not in the ${c.since} version yet` : `Changed since the ${c.since} version`) : undefined
}

function Row({ on, onPick, name, real, depth = 0, note, icon, mark }: { on: boolean; onPick: () => void; name: string; real?: string; depth?: number; note?: string; icon?: 'lock'; mark?: string }) {
  return (
    <button type="button" className="wf-row" aria-current={on || undefined} style={{ paddingLeft: `calc(var(--s3) + ${depth} * 14px)` }} onClick={onPick}>
      <span className="wf-name">{name}</span>
      {real && <span className="wf-real">{real}</span>}
      {mark && <span className="wf-mark" title={mark}><span className="sr">{mark}</span></span>}
      {note && <span className="wf-note">{icon && <Icon name={icon} size={12} />}{note}</span>}
    </button>
  )
}

function StepsTree({ view, changes, open, onOpen, plain }: { view: FolderView; changes?: Changes; open?: string; onOpen: (f: string) => void; plain?: boolean }) {
  const used = new Set(view.steps.flatMap((s) => s.files))
  const rest = view.files.filter((f) => !used.has(f.path) && f.path !== 'workflow.yaml')
  const main = view.files.find((f) => f.path === 'workflow.yaml')
  return (
    <>
      {main && <Row on={open === main.path} onPick={() => onOpen(main.path)} name="The workflow" real="workflow.yaml" mark={markText(changes, main.path)} />}
      {view.steps.filter((s) => !plain || s.files.length > 0).map((s) => (
        <div key={s.id} className="wf-group" role="group" aria-label={s.label}>
          <span className="wf-step"><KindIcon kind={s.kind} size={14} /><span>{s.label}</span></span>
          {!plain && s.code === 'platform' && <Row on={open === platformFile(s.use)} onPick={() => onOpen(platformFile(s.use))} depth={1} name="Code" note="built in" icon="lock" />}
          {!plain && s.code === 'missing' && <span className="wf-missing">Its code is not written yet.</span>}
          {[...s.files].sort(byUse).map((p) => <Row key={p} on={open === p} onPick={() => onOpen(p)} depth={1} name={shortName(p) || fileName(p)} real={shortName(p) ? fileName(p) : undefined} mark={markText(changes, p)} />)}
        </div>
      ))}
      {rest.length > 0 && (
        <div className="wf-group" role="group" aria-label="The rest of the folder">
          <span className="wf-step"><Icon name="folder" size={14} /><span>The rest of the folder</span></span>
          {rest.map((f) => <Row key={f.path} on={open === f.path} onPick={() => onOpen(f.path)} depth={1} name={f.path} mark={markText(changes, f.path)} />)}
        </div>
      )}
    </>
  )
}

function FoldersTree({ view, changes, open, onOpen }: { view: FolderView; changes?: Changes; open?: string; onOpen: (f: string) => void }) {
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set())
  const label = new Map(view.steps.map((s) => [s.id, s.label]))
  const flip = (p: string) => setClosed((c) => { const n = new Set(c); if (!n.delete(p)) n.add(p); return n })
  return (
    <>
      {folderRows(view.files, closed).map((r) => r.kind === 'dir' ? (
        <button key={`d:${r.path}`} type="button" className="wf-row wf-dir" aria-expanded={!closed.has(r.path)} style={{ paddingLeft: `calc(var(--s3) + ${r.depth} * 14px)` }} onClick={() => flip(r.path)}>
          <Icon name={closed.has(r.path) ? 'chevronRight' : 'chevronDown'} size={13} /><span className="wf-name">{r.name}</span>
        </button>
      ) : <Row key={r.path} on={open === r.path} onPick={() => onOpen(r.path)} depth={r.depth} name={r.name} note={r.file!.steps.length ? label.get(r.file!.steps[0]) : undefined} mark={markText(changes, r.path)} />)}
    </>
  )
}

/** The list of files, by step or by folder. `plain`: only files that are there, without the code of built in steps. */
export function FilesNav({ view, changes, open, onOpen, plain }: { view: FolderView; changes?: Changes; open?: string; onOpen: (f: string) => void; plain?: boolean }) {
  const [by, setBy] = usePersisted<'steps' | 'folders'>('workflow-files-by', 'steps')
  // only the list moves, never the page
  useEffect(() => {
    const tree = document.querySelector('.wf-tree')
    const row = tree?.querySelector('[aria-current]')
    if (!tree || !row) return
    const [t, r] = [tree.getBoundingClientRect(), row.getBoundingClientRect()]
    if (r.top < t.top) tree.scrollTop -= t.top - r.top
    else if (r.bottom > t.bottom) tree.scrollTop += r.bottom - t.bottom
  }, [open, by])
  // on a phone the list is above the file: go to the file that was picked
  const pick = (f: string) => {
    onOpen(f)
    if (matchMedia('(max-width: 860px)').matches) document.getElementById('wf-file')?.scrollIntoView({ block: 'start' })
  }
  return (
    <nav className="wf-files" aria-label="Files of the workflow">
      <div className="wf-by"><SegmentedControl label="Arrange the files by" value={by} onChange={setBy} options={[{ id: 'steps', label: 'By step' }, { id: 'folders', label: 'By folder' }]} /></div>
      <div className="wf-tree">{by === 'steps' ? <StepsTree view={view} changes={changes} open={open} onOpen={pick} plain={plain} /> : <FoldersTree view={view} changes={changes} open={open} onOpen={pick} />}</div>
    </nav>
  )
}

/** The text with line numbers. The numbers are drawn by the stylesheet, so they are not copied along. */
export const CodeText = memo(function CodeText({ path, text }: { path: string; text: string }) {
  const lang = langOf(path)
  const lines = useMemo(() => highlight(text, lang), [text, lang])
  return (
    <pre className="wf-text" data-wrap={lang === 'markdown' || lang === 'plain' || undefined} tabIndex={0} aria-label={path}>
      {lines.map((l, i) => <span key={i} className="wf-ln">{l.length ? l.map((p, j) => (p.mark ? <span key={j} className={`hl-${p.mark}`}>{p.text}</span> : p.text)) : ''}{'\n'}</span>)}
    </pre>
  )
})

/** The bar over a file: its path, what it is for, and the steps that use it. */
export function FileHead({ path, what, mark, steps, onStep, actions }: { path: string; what?: string; mark?: string; steps: { id: string; label: string }[]; onStep: (id: string) => void; actions?: ReactNode }) {
  return (
    <header className="wf-head">
      <div className="wf-title">
        <code>{path}</code>
        <span className="small muted">
          {what}{mark && <> <span className="wf-since">{mark}.</span></>}
          {steps.length > 0 && <> {steps.length > 1 ? 'Steps' : 'Step'}: {steps.map((s, i) => <span key={s.id}>{i > 0 && ', '}<button type="button" className="linklike" onClick={() => onStep(s.id)} title="Show it on the canvas">{s.label}</button></span>)}.</>}
        </span>
      </div>
      {actions && <div className="row wf-actions">{actions}</div>}
    </header>
  )
}

type Shown = { path: string; size: number; content?: string; hash?: string; notShown?: 'large' | 'not text' }

function FileView({ view, file, mark, onStep, onSaved }: { view: FolderView; file: WorkflowFile; mark?: string; onStep: (id: string) => void; onSaved: () => void }) {
  // the time of the last change is part of the address, so a change made in an editor is read again and nothing else is
  const f = useGet<Shown>(`/api/clients/${encodeURIComponent(view.name)}/file?path=${encodeURIComponent(file.path)}&at=${file.changedAt}-${file.size}`)
  const [first] = useState(file.changedAt)
  const shown = f.data?.path === file.path ? f.data : undefined
  const text = shown?.content
  const where = `${getTenant()}/${view.name}`
  const [editing, setEditing] = useState(() => hasDraft(draftKey(where, file.path)))
  const [saved, setSaved] = useState<Saved>()
  const done = (s?: Saved) => {
    setEditing(false)
    setSaved(s)
    if (s) f.reload(), onSaved()
  }
  return (
    <>
      <FileHead path={file.path} what={file.what} mark={mark} steps={view.steps.filter((s) => file.steps.includes(s.id))} onStep={onStep}
        actions={<>
          {file.changedAt !== first && <span className="small wf-fresh" role="status">Updated {new Date(file.changedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>}
          {text !== undefined && !editing && <CopyButton text={text} />}
          {text !== undefined && !editing && <Button size="sm" icon="pencil" onClick={() => { setSaved(undefined); setEditing(true) }}>Edit</Button>}
          {view.open?.editor && <Button size="sm" onClick={() => void openWith(view.name, 'editor', file.path)}>Open in VS Code</Button>}
        </>} />
      {saved && !editing && <div className="wf-said"><SaveResult saved={saved} /></div>}
      {editing && text !== undefined ? <EditFile key={file.path} client={view.name} where={where} path={file.path} content={text} hash={shown!.hash!} onDone={done} />
        : f.error && !shown ? <InlineError title="This file could not be read" message={f.error} onRetry={f.reload} />
        : !shown ? <div className="wf-wait"><Skeleton h={14} w="60%" /><Skeleton h={14} w="80%" /><Skeleton h={14} w="45%" /></div>
          : text !== undefined ? (text ? <CodeText path={file.path} text={text} /> : <p className="wf-wait muted">This file is empty.</p>)
            : <p className="wf-wait muted">{shown.notShown === 'large' ? `This file is too long to show here (${sizeText(shown.size)}). Open it in your editor.` : 'This is not a text file. Open it from the folder.'}</p>}
    </>
  )
}

/** The code of a step that came with the platform: read only, shared by every workflow. */
function PlatformView({ client, use, steps, onStep, onCopied }: { client: string; use: string; steps: { id: string; label: string }[]; onStep: (id: string) => void; onCopied: (file: string) => void }) {
  const src = useGet<{ name: string; file: string; origin: string; blueprint?: string; content: string }>(`/api/components/source?name=${encodeURIComponent(use)}`)
  const d = src.data?.name === use ? src.data : undefined
  const [busy, setBusy] = useState(false)
  // the platform runs these itself; the server refuses them too, with the reason
  const canCopy = steps.length > 0 && !/^(triggers|flow)\/|^agents\/long-run$/.test(use)
  const copy = async () => {
    setBusy(true)
    try {
      onCopied((await POST<{ file: string }>(`/api/clients/${encodeURIComponent(client)}/steps/${encodeURIComponent(steps[0].id)}/copy`, {})).file)
      toast(`"${steps[0].label}" now uses its own code.`)
    } catch (e) {
      toast((e as Error).message, true)
      setBusy(false)
    }
  }
  if (src.error && !d) return <><FileHead path={use} steps={steps} onStep={onStep} /><p className="wf-wait muted">The code of this step is not part of this installation.</p></>
  if (!d) return <Loading what="the code" />
  return (
    <>
      <FileHead path={use} what={d.blueprint ? `Comes with the ${d.blueprint} blueprint. It is not in your folder, so it is read only.` : 'Comes with Code Hands AI. It is not in your folder, so it is read only.'} steps={steps} onStep={onStep}
        actions={<><CopyButton text={d.content} />{canCopy && <Button size="sm" loading={busy} disabled={busy} title={steps.length > 1 ? `For the step ${steps[0].label}` : undefined} onClick={() => void copy()}>Make my own copy</Button>}</>} />
      <CodeText path={d.file} text={d.content} />
    </>
  )
}

/**
 * The Code tab of a workflow with a folder on this computer: where it is, what opens it, its files by step or by folder,
 * and one file. `actions` stand next to the open buttons and `aside` under them: the places for what belongs to the folder as
 * a whole (committing it, writing missing code, sharing it with a teammate).
 */
export default function CodePane({ folder, step, file, onFile, onStep, onChange, actions, aside }: { folder: string; /** Open on the files of this step, when no file is named. */ step?: string; file?: string; onFile: (f: string) => void; onStep: (id: string) => void; /** A file was written from here. */ onChange: () => void; actions?: ReactNode; aside?: ReactNode }) {
  const v = useGet<FolderView>(`/api/clients/${encodeURIComponent(folder)}/files`, { every: 2500 })
  const view = v.data
  // asked again only when a file was written
  const newest = view ? `${view.files.length}-${Math.max(0, ...view.files.map((f) => f.changedAt))}` : ''
  const changes = useGet<Changes>(view ? `/api/clients/${encodeURIComponent(folder)}/changes?at=${newest}` : null).data
  const wanted = step ? view?.steps.find((s) => s.id === step) : undefined
  const open = file || (wanted && fileOfStep(wanted)) || (view && firstFile(view))
  const use = open && platformUse(open)
  const found = view?.files.find((f) => f.path === open)
  if (v.error && !view) return <InlineError title="The files could not be read" message={v.error} onRetry={v.reload} />
  if (!view) return <Loading what="the files" />
  return (
    <div className="wf-code">
      <Where view={view} actions={actions} />
      {aside}
      {view.problem && <Notice tone="bad">workflow.yaml cannot be read, so the steps are not known. {view.problem}</Notice>}
      <div className="wf-split">
        <FilesNav view={view} changes={changes} open={open} onOpen={onFile} />
        <section className="wf-file" id="wf-file" aria-label="File">
          {use ? <PlatformView key={use} client={view.name} use={use} steps={view.steps.filter((s) => s.use === use)} onStep={onStep} onCopied={(f) => { onFile(f); v.reload(); onChange() }} />
            : found ? <FileView key={found.path} view={view} file={found} mark={markText(changes, found.path)} onStep={onStep} onSaved={() => { v.reload(); onChange() }} />
              : <p className="wf-wait muted">{open ? <><code>{open}</code> is not in the folder any more. Pick another file.</> : 'There are no files in this folder yet.'}</p>}
        </section>
      </div>
    </div>
  )
}
