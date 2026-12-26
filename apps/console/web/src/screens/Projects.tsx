import { useEffect, useId, useState } from 'react'
import { ApiError, GET, POST, go, useGet, when } from '../api'
import { workflowFiles } from '../workflow-files'
import { Button, Card, Chip, Dialog, EmptyState, ErrorBox, Field, Icon, Input, Loading, Menu, Notice, PageHeader, Select, Textarea, confirmDialog, toast } from '../ui'
import { aiReady } from '../checklist'
import { resumeBlueprint, type SavedInterview } from '../resume'
import { desktopShell } from '../desktop-shell'
import { useWorkflowNames } from '../workflow-names'

export interface ProjectsInfo {
  enabled: boolean
  current: { name: string; root: string; key: string; blueprint: string | null } | null
  recent: { root: string; name: string; lastOpened: string }[]
  defaultLocation: string
  git: { installed: boolean; identity: { name?: string; email?: string } }
}

interface FileStatus { path: string; code: string; state: string }
interface Status { isRepo: boolean; branch: string | null; hasCommits: boolean; clean: boolean; files: FileStatus[]; remote: string | null; ahead: number | null }
export interface Current {
  project: { name: string; root: string; key: string; blueprint: string | null }
  status: Status
  log: { sha: string; subject: string; author: string; date: string }[]
  identity: { name?: string; email?: string }
  runs: { at: string; kind: string; client: string; workflow: string }[]
}

const msg = (e: unknown) => (e as Error).message

/** Folder box with a Browse button when the desktop shell can show its folder picker. */
function FolderField({ label, value, onChange, title, placeholder, help }: { label: string; value: string; onChange: (v: string) => void; title: string; placeholder?: string; help?: string }) {
  const shell = desktopShell()
  const id = useId()
  return (
    <div className="fieldset">
      <label className="field-label" htmlFor={id}>{label}</label>
      <span className="row" style={{ flexWrap: 'nowrap' }}>
        <Input id={id} type="text" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-describedby={help ? `${id}-h` : undefined} />
        {shell?.pickFolder && <Button onClick={async () => { const p = await shell.pickFolder!({ title, defaultPath: value || undefined }); if (p) onChange(p) }} icon="folder">Browse</Button>}
      </span>
      {help && <span id={`${id}-h`} className="field-help">{help}</span>}
    </div>
  )
}

function IdentityFields({ id, setId }: { id: { name: string; email: string }; setId: (v: { name: string; email: string }) => void }) {
  return (
    <Notice tone="warn">
      <div className="col" style={{ gap: 'var(--s2)' }}>
        <b>Git does not know who you are yet.</b>
        <span className="small">Your name and email go on the commits, so they are yours alone. They are saved in this project only, not on the machine.</span>
        <div className="form-grid">
          <Field label="Your name"><Input type="text" value={id.name} onChange={(e) => setId({ ...id, name: e.target.value })} /></Field>
          <Field label="Your email"><Input type="email" value={id.email} onChange={(e) => setId({ ...id, email: e.target.value })} /></Field>
        </div>
      </div>
    </Notice>
  )
}

/** The first screen of the desktop app: pick or create the folder the whole console works in. */
export function Projects({ info, reload, wanted }: { info: ProjectsInfo; reload: () => void; /** The screen that was asked for while no project is open. */ wanted?: string }) {
  return (
    <>
      <PageHeader title="Projects" description="A project is a folder with its own git repository. Everything Ask AI writes, and everything you build, is saved in the project you pick here." />
      {wanted && <div key={wanted} role="status"><Notice tone="warn"><b>{wanted} needs an open project.</b> Create one or open an existing one below. {wanted} opens right after that.</Notice></div>}
      {!info.git.installed && <Notice tone="bad">Git is not installed or not on the PATH. Install Git for Windows, then start Code Hands AI again. Projects need it.</Notice>}
      {info.current && <CurrentProject info={info} reload={reload} />}
      <div className="cards" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 380px), 1fr))' }}>
        <NewProject info={info} reload={reload} />
        <OpenProject info={info} reload={reload} />
      </div>
    </>
  )
}

function NewProject({ info, reload }: { info: ProjectsInfo; reload: () => void }) {
  const [name, setName] = useState('')
  const [location, setLocation] = useState(info.defaultLocation)
  const [blueprint, setBlueprint] = useState('')
  const [needsId, setNeedsId] = useState(!info.git.identity.name || !info.git.identity.email ? true : false)
  const [id, setId] = useState({ name: info.git.identity.name ?? '', email: info.git.identity.email ?? '' })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string>()
  const bps = useGet<any[]>('/v1/blueprints')
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  const create = async () => {
    setBusy(true)
    setErr(undefined)
    try {
      await POST('/api/projects', { name: name.trim(), location, ...(blueprint ? { blueprint } : {}), ...(needsId ? { identity: id } : {}) })
      toast(`Project ${name.trim()} created and committed.`)
      reload()
    } catch (e) {
      if (e instanceof ApiError && e.body?.needsIdentity) setNeedsId(true)
      setErr(msg(e))
      setBusy(false)
    }
  }
  const sep = location.includes('/') && !location.includes('\\') ? '/' : '\\'
  const why = !slug ? 'Give the project a name.' : !info.git.installed ? 'Git is not installed.' : needsId && (!id.name.trim() || !id.email.trim()) ? 'Fill in your name and email.' : ''
  return (
    <Card title="New project" description="Makes the folder, starts a git repository on the branch main, writes the scaffold and makes the first commit as you.">
      <form className="col" onSubmit={(e) => { e.preventDefault(); if (!why) void create() }}>
        <Field label="Project name" help={slug ? undefined : 'A short name, such as the client or the process.'}><Input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme orders" /></Field>
        <FolderField label="Where to put it" value={location} onChange={setLocation} title="Choose where the project folder goes" help={`The folder will be ${location}${location.endsWith(sep) ? '' : sep}${slug || '...'}`} />
        <Field label="Starting blueprint" optional help="A ready-made workflow to start from."><Select value={blueprint} onChange={(e) => setBlueprint(e.target.value)}>
          <option value="">None, Ask AI picks the closest one</option>
          {(bps.data ?? []).map((b) => <option key={b.name} value={b.name}>{b.title}</option>)}
        </Select></Field>
        {needsId && <IdentityFields id={id} setId={setId} />}
        <ErrorBox error={err} />
        <div className="row"><Button type="submit" variant="primary" icon="plus" loading={busy} disabled={!!why}>Create the project</Button>{why && !busy && <span className="small muted">{why}</span>}</div>
      </form>
    </Card>
  )
}

function OpenProject({ info, reload }: { info: ProjectsInfo; reload: () => void }) {
  const [root, setRoot] = useState('')
  const [err, setErr] = useState<string>()
  const [busy, setBusy] = useState(false)
  const open = async (r: string) => {
    setBusy(true)
    setErr(undefined)
    try {
      await POST('/api/projects/open', { root: r })
      reload()
    } catch (e) {
      setErr(msg(e))
      setBusy(false)
    }
  }
  const forget = async (p: { root: string; name: string }) => {
    if (!(await confirmDialog({ title: `Remove ${p.name} from the recent list?`, body: <p>Only the entry in this list goes. The folder <code>{p.root}</code> and everything in it stays where it is, and you can open it again later.</p>, confirmLabel: 'Remove from the list' }))) return
    await POST('/api/projects/forget', { root: p.root })
    reload()
  }
  return (
    <Card title="Open an existing project" description={<>Pick a folder that already holds a Code Hands AI project (it has a <code>jiffy.project.json</code>).</>}>
      <form className="col" onSubmit={(e) => { e.preventDefault(); void open(root.trim()) }}>
        <FolderField label="Project folder" value={root} onChange={setRoot} title="Choose a Code Hands AI project folder" placeholder="C:\Users\you\Documents\Code Hands AI\projects\acme-orders" />
        <ErrorBox error={err} />
        <div className="row"><Button type="submit" variant="primary" loading={busy} disabled={!root.trim()}>Open it</Button></div>
      </form>
      <h3>Recent</h3>
      {info.recent.length === 0 ? <EmptyState icon="folder" title="No recent projects">Projects you open or create show up here, so you can come back to them in one click.</EmptyState> : (
        <ul className="col" style={{ listStyle: 'none', padding: 0, margin: 0, gap: 'var(--s2)' }}>
          {info.recent.map((p) => (
            <li key={p.root} className="row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap' }}>
              <span style={{ minWidth: 0 }}><b>{p.name}</b><br /><span className="small muted" style={{ overflowWrap: 'anywhere' }}>{p.root}</span><br /><span className="small muted">{when(p.lastOpened)}</span></span>
              <span className="row" style={{ flexWrap: 'nowrap' }}>
                <Button size="sm" disabled={busy} onClick={() => void open(p.root)}>Open</Button>
                <Button size="sm" variant="quiet" aria-label={`Remove ${p.name} from the recent list`} onClick={() => void forget(p)}>Remove</Button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}

const STATE_TONE: Record<string, 'accent' | 'success' | 'warning' | 'danger' | undefined> = { modified: 'accent', added: 'success', untracked: 'success', deleted: 'danger' }

function CurrentProject({ info, reload }: { info: ProjectsInfo; reload: () => void }) {
  const { nameOf } = useWorkflowNames()
  const cur = useGet<Current>('/api/projects/current')
  const saved = useGet<SavedInterview[]>('/api/interviews')
  const ai = useGet<{ providers: { id: string; ready: boolean }[] }>('/api/ai')
  const bps = useGet<{ name: string }[]>('/v1/blueprints')
  const [committing, setCommitting] = useState<string[] | null>(null)
  const [gh, setGh] = useState(false)
  const [busy, setBusy] = useState('')
  const d = cur.data
  const act = async (what: string, f: () => Promise<unknown>, done: string) => {
    setBusy(what)
    try {
      await f()
      toast(done)
      cur.reload()
    } catch (e) {
      toast(msg(e), true)
    }
    setBusy('')
  }
  if (!d) return cur.error ? <ErrorBox error={cur.error} onRetry={cur.reload} /> : <Loading what="the project" />
  const st = d.status
  // without an AI to talk to, what this project can do today is run its blueprint's sample, which needs no model key
  const started = resumeBlueprint(saved.data, d.project.blueprint)
  const noAi = !!ai.data && !aiReady(ai.data.providers)
  const sample = noAi && bps.data?.some((b) => b.name === d.project.blueprint) ? d.project.blueprint : null
  const push = async () => {
    const where = st.remote ?? 'its remote'
    const n = st.ahead ?? 0
    if (!(await confirmDialog({ title: `Push ${n} commit${n === 1 ? '' : 's'}?`, body: <p>Sends the {n} commit{n === 1 ? '' : 's'} on <b>{st.branch}</b> to <code>{where}</code>. Anyone who can see that repository will see them.</p>, confirmLabel: 'Push' }))) return
    await act('push', () => POST('/api/projects/current/push'), 'Pushed.')
  }
  const close = async () => {
    await POST('/api/projects/close')
    reload()
  }
  return (
    <Card title={d.project.name} actions={<><Chip status="success">open</Chip><Button size="sm" variant="quiet" onClick={close}>Close project</Button></>}>
      <RepoLine status={st} root={d.project.root} />
      {noAi && <Notice>No AI is connected yet, so Ask AI cannot answer. {sample ? 'The blueprint sample runs without one. ' : ''}<a href="#/settings">Connect one in AI settings</a>.</Notice>}
      <div className="row">
        {sample && <Button variant="primary" icon="play" onClick={() => go(`/workflow/${sample}`)}>Run the blueprint sample</Button>}
        <Button variant={sample ? undefined : 'primary'} icon="sparkles" onClick={() => go(started ? started.href.slice(1) : d.project.blueprint ? `/ask?blueprint=${d.project.blueprint}` : '/ask')}>{started ? started.label : 'Ask AI in this project'}</Button>
        {started && <Button variant="quiet" onClick={() => go('/ask')}>Ask AI for something else</Button>}
        <ProjectButtons />
        <Button disabled={st.clean} icon="gitCommit" onClick={() => setCommitting(st.files.map((f) => f.path))}>Commit changes</Button>
        {!st.remote && <Button disabled={!!busy || !st.hasCommits} icon="github" onClick={() => setGh(true)}>Create a private GitHub repo and push</Button>}
        {st.remote && <Button disabled={!!busy || (st.ahead ?? 0) === 0} loading={busy === 'push'} icon="arrowUp" onClick={() => void push()}>Push{st.ahead ? ` (${st.ahead} commit${st.ahead === 1 ? '' : 's'})` : ''}</Button>}
      </div>
      <span className="small muted">Nothing is committed or pushed unless you press a button here, and each one asks first.</span>
      {st.files.length > 0 && <ChangedFiles files={st.files} />}
      {d.log.length > 0 && <details><summary className="small">Recent commits ({d.log.length})</summary><ul className="small">{d.log.map((l) => <li key={l.sha}><code>{l.sha}</code> {l.subject} <span className="muted">by {l.author}</span></li>)}</ul></details>}
      {d.runs.length > 0 && <details><summary className="small">Recent deploys and runs from this project ({d.runs.length})</summary><ul className="small">{d.runs.map((r, i) => <li key={i}>{when(r.at)}: {r.kind} of {nameOf(r.workflow)} ({r.client})</li>)}</ul></details>}
      {committing && <CommitDialog files={st.files} initial={committing} identity={d.identity} branch={st.branch ?? undefined} onClose={() => setCommitting(null)} onDone={() => { setCommitting(null); cur.reload(); toast('Committed. Nothing was pushed.') }} />}
      {gh && <GithubDialog suggested={d.project.name} onClose={() => setGh(false)} onDone={() => { setGh(false); cur.reload() }} />}
      <span className="small muted">Your git identity here: {d.identity.name ? `${d.identity.name} <${d.identity.email}>` : 'not set, you will be asked on the first commit'}. {info.git.installed ? '' : 'Git is missing.'}</span>
    </Card>
  )
}

function RepoLine({ status, root }: { status: Status; root: string }) {
  return (
    <div className="col" style={{ gap: 'var(--s2)' }}>
      <span className="small muted" style={{ overflowWrap: 'anywhere' }}><code>{root}</code></span>
      <span className="repo-line">
        <Chip icon="gitBranch">{status.branch ?? 'no branch'}</Chip>
        {status.clean ? <Chip status="success">clean</Chip> : <Chip status="warning">{status.files.length} changed file{status.files.length === 1 ? '' : 's'}</Chip>}
        {status.remote ? <Chip icon="github">{status.remote.replace('https://github.com/', '')}</Chip> : <Chip>not on GitHub</Chip>}
        {status.ahead ? <Chip status="accent">{status.ahead} to push</Chip> : null}
      </span>
    </div>
  )
}

function ChangedFiles({ files }: { files: FileStatus[] }) {
  return (
    <details open={files.length <= 8}>
      <summary className="small">Changed files ({files.length})</summary>
      <div className="file-chips">{files.map((f) => <div key={f.path} className="row"><Chip status={STATE_TONE[f.state]}>{f.state}</Chip> <code style={{ overflowWrap: 'anywhere' }}>{f.path}</code></div>)}</div>
    </details>
  )
}

const openProjectIn = (what: 'open-folder' | 'open-claude' | 'open-codex') => POST(`/api/projects/current/${what}`).catch((e) => toast(msg(e), true))

/** Open the selected project in Explorer or a local CLI. */
export function ProjectButtons() {
  const [busy, setBusy] = useState('')
  const run = async (what: 'open-folder' | 'open-claude' | 'open-codex') => {
    setBusy(what)
    await openProjectIn(what)
    setBusy('')
  }
  return (
    <>
      <Button disabled={!!busy} icon="terminal" onClick={() => void run('open-claude')}>Open in Claude Code</Button>
      <Button disabled={!!busy} icon="terminal" onClick={() => void run('open-codex')}>Open in Codex</Button>
      <Button disabled={!!busy} icon="folder" onClick={() => void run('open-folder')}>Open folder</Button>
    </>
  )
}

/** Read Git on demand, including edits made by a CLI while this page was open. */
export function WorkflowFilesButton({ projectKey, tenant, name, disabled }: { projectKey: string; tenant: string; name: string; disabled: boolean }) {
  const [busy, setBusy] = useState(false)
  const [review, setReview] = useState<{ files: FileStatus[]; identity: Current['identity']; branch?: string } | null>(null)
  const load = async () => {
    setBusy(true)
    try {
      const current = await GET<Current>('/api/projects/current')
      if (current.project.key !== projectKey) throw new Error('The project changed. Reopen this workflow.')
      if (!current.status.isRepo) throw new Error('Open a Git project to commit files.')
      const files = workflowFiles(current.status.files, tenant, name)
      if (!files.length) return toast('No uncommitted files in this workflow.')
      setReview({ files, identity: current.identity, branch: current.status.branch ?? undefined })
    } catch (e) {
      toast(msg(e), true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Button icon="gitCommit" loading={busy} disabled={disabled || busy} onClick={() => void load()}>Review workflow files</Button>
      {review && <CommitDialog {...review} initial={review.files.map(f => f.path)} projectKey={projectKey}
        onClose={() => setReview(null)} onDone={() => { setReview(null); toast('Workflow files committed locally. Nothing was pushed.') }} />}
    </>
  )
}

/** The Commit button's dialog. The owner edits the message and ticks the files; nothing is pushed. It says exactly what will be committed. */
export function CommitDialog({ files, initial, identity, onClose, onDone, defaultMessage, branch, projectKey }: { files: FileStatus[] | { path: string }[]; initial: string[]; identity: { name?: string; email?: string }; onClose: () => void; onDone: () => void; defaultMessage?: string; branch?: string; projectKey?: string }) {
  const [message, setMessage] = useState(defaultMessage ?? '')
  const [picked, setPicked] = useState(new Set(initial))
  const [needsId, setNeedsId] = useState(!identity.name || !identity.email)
  const [id, setId] = useState({ name: identity.name ?? '', email: identity.email ?? '' })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string>()
  const commit = async () => {
    setBusy(true)
    setErr(undefined)
    try {
      await POST('/api/projects/current/commit', { message, files: [...picked], projectKey, ...(needsId ? { identity: id } : {}) })
      onDone()
    } catch (e) {
      if (e instanceof ApiError && e.body?.needsIdentity) setNeedsId(true)
      setErr(msg(e))
      setBusy(false)
    }
  }
  const toggle = (p: string) => setPicked((s) => { const n = new Set(s); n.has(p) ? n.delete(p) : n.add(p); return n })
  const who = needsId ? (id.name && id.email ? `${id.name} <${id.email}>` : 'you') : `${identity.name} <${identity.email}>`
  return (
    <Dialog
      as="form" onSubmit={() => void commit()} busy={busy} onClose={onClose} size="lg" title="Commit these changes"
      description="Check the selected files for client data and secrets. Only ticked files are committed locally. Nothing is pushed."
      footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button type="submit" variant="primary" icon="gitCommit" loading={busy} disabled={!message.trim() || picked.size === 0 || (needsId && (!id.name.trim() || !id.email.trim()))}>Commit {picked.size} file{picked.size === 1 ? '' : 's'}</Button></>}
    >
      <Field label="Commit message" help="Describe the change in your own words."><Textarea autoFocus rows={3} value={message} onChange={(e) => setMessage(e.target.value)} /></Field>
      <fieldset className="col" style={{ border: 0, padding: 0, margin: 0, gap: 'var(--s1)' }}>
        <legend className="small muted" style={{ padding: 0, marginBottom: 'var(--s1)' }}>Files ({picked.size} of {files.length})</legend>
        <div className="file-chips">
          {files.map((f) => (
            <label key={f.path} className="check-row small">
              <input type="checkbox" checked={picked.has(f.path)} onChange={() => toggle(f.path)} /> <code style={{ overflowWrap: 'anywhere' }}>{f.path}</code>
            </label>
          ))}
        </div>
      </fieldset>
      {needsId && <IdentityFields id={id} setId={setId} />}
      <ErrorBox error={err} />
      <p className="small muted"><Icon name="info" size={13} /> This commits {picked.size} file{picked.size === 1 ? '' : 's'}{branch ? <> on <b>{branch}</b></> : null} as {who}. It stays on this computer until you push.</p>
    </Dialog>
  )
}

/** Names the repo, the visibility and the account before anything is created. The owner must tick the box and press the button. */
function GithubDialog({ suggested, onClose, onDone }: { suggested: string; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(suggested.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''))
  const [visibility, setVisibility] = useState<'private' | 'public'>('private')
  const [plan, setPlan] = useState<{ account: string; name: string; visibility: string; full: string }>()
  const [err, setErr] = useState<string>()
  const [ok, setOk] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    setPlan(undefined)
    setOk(false)
    const t = setTimeout(() => {
      POST('/api/projects/current/github/plan', { name, visibility }).then((p) => { setPlan(p); setErr(undefined) }).catch((e) => setErr(msg(e)))
    }, 300)
    return () => clearTimeout(t)
  }, [name, visibility])
  const create = async () => {
    if (!plan) return
    setBusy(true)
    try {
      const r = await POST('/api/projects/current/github', { name: plan.name, visibility: plan.visibility, account: plan.account, confirmed: true })
      toast(`Created ${r.plan.full} and pushed.`)
      onDone()
    } catch (e) {
      setErr(msg(e))
      setBusy(false)
    }
  }
  return (
    <Dialog
      as="form" onSubmit={() => void create()} busy={busy} onClose={onClose} title="Create a GitHub repository"
      description="This uses the GitHub CLI you already signed in with. It creates the repository and pushes the project. Nothing happens until you confirm."
      footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button type="submit" variant="primary" icon="github" loading={busy} disabled={!plan || !ok}>Create and push</Button></>}
    >
      <Field label="Repository name"><Input type="text" value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="Visibility"><Select value={visibility} onChange={(e) => setVisibility(e.target.value as 'private' | 'public')}><option value="private">Private (only you and people you invite)</option><option value="public">Public (anyone can see it)</option></Select></Field>
      <ErrorBox error={err} />
      {plan && (
        <Notice tone={plan.visibility === 'public' ? 'warn' : undefined}>
          <div className="col" style={{ gap: 'var(--s2)' }}>
            <span>Account: <b>{plan.account}</b></span>
            <span>Repository: <b>{plan.full}</b></span>
            <span>Visibility: <b>{plan.visibility}</b></span>
            <label className="check-row"><input type="checkbox" checked={ok} onChange={(e) => setOk(e.target.checked)} /><span>I confirm: create <b>{plan.full}</b> as a {plan.visibility} repository and push this project to it.</span></label>
          </div>
        </Notice>
      )}
    </Dialog>
  )
}

/** A strip above every screen in the desktop app: which project is open, its branch and whether it has changes. */
export function ProjectHeader({ info }: { info: ProjectsInfo }) {
  const cur = useGet<Current>(info.current ? '/api/projects/current' : null, { every: 20000 })
  const [committing, setCommitting] = useState(false)
  if (!info.current) return null
  const st = cur.data?.status
  return (
    <div className="projectbar" role="region" aria-label="Open project">
      <span className="row" style={{ minWidth: 0, flexWrap: 'wrap' }}>
        <a href="#/projects"><b>{info.current.name}</b></a>
        {st && <><Chip icon="gitBranch">{st.branch ?? 'no branch'}</Chip>{st.clean ? <Chip status="success">clean</Chip> : <Chip status="warning">{st.files.length} changed</Chip>}</>}
      </span>
      <span className="row">
        {st && !st.clean && <Button size="sm" variant="quiet" onClick={() => setCommitting(true)}>Commit changes</Button>}
        <Menu label="Open the project" align="end" triggerClass="sm quiet" trigger={<>Open in <Icon name="chevronDown" size={12} /></>} items={[
          { label: 'Claude Code', icon: 'terminal', onSelect: () => void openProjectIn('open-claude') },
          { label: 'Codex', icon: 'terminal', onSelect: () => void openProjectIn('open-codex') },
          { label: 'Its folder', icon: 'folder', onSelect: () => void openProjectIn('open-folder') },
        ]} />
      </span>
      {committing && st && cur.data && <CommitDialog files={st.files} initial={st.files.map((f) => f.path)} identity={cur.data.identity} branch={st.branch ?? undefined} onClose={() => setCommitting(false)} onDone={() => { setCommitting(false); cur.reload(); toast('Committed. Nothing was pushed.') }} />}
    </div>
  )
}
