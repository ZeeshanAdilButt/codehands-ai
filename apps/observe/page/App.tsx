import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { Project } from '../src/store.ts'
import { call, useGet } from './api.ts'
import { Connect } from './Connect.tsx'
import { Explorer } from './Explorer.tsx'
import { Icon, type IconName } from './icons.tsx'

export type Place = 'traces' | 'review' | 'connect'
const PLACES: Record<Place, { label: string; icon: IconName; group: string }> = {
  traces: { label: 'Traces', icon: 'traces', group: 'Inspect' },
  review: { label: 'Review queue', icon: 'inbox', group: 'Inspect' },
  connect: { label: 'Connect', icon: 'plug', group: 'Set up' },
}
/** `#/<project>/<place>/<trace>`: every view has an address that can be sent to somebody. */
export const link = (project: string, place: Place, trace?: string) => `#/${[project, place, ...(trace ? [trace] : [])].map(encodeURIComponent).join('/')}`
function read(): { project?: string; place: Place; trace?: string } {
  try {
    const [project, place, trace] = location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent)
    return { project: project || undefined, place: place && Object.hasOwn(PLACES, place) ? (place as Place) : 'traces', trace: trace || undefined }
  } catch { return { place: 'traces' } }
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { ref.current?.showModal() }, [])
  return (
    <dialog ref={ref} onClose={onClose} aria-labelledby="dialog-title">
      <div className="dialog-head"><h2 id="dialog-title">{title}</h2><button className="bare" aria-label="Close" onClick={() => ref.current?.close()}><Icon name="close" /></button></div>
      {children}
    </dialog>
  )
}
export const Problem = ({ text, again }: { text: string; again?: () => void }) => <div className="problem" role="alert"><span>{text}</span>{again && <button onClick={again}>Try again</button>}</div>

function NewProject({ onClose, onMade }: { onClose: () => void; onMade: (p: Project) => void }) {
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try { onMade(await call<Project>('POST', '/projects', { name })) } catch (x) { setError((x as Error).message); setBusy(false) }
  }
  return (
    <Dialog title="New project" onClose={onClose}>
      <form onSubmit={save}>
        <label>Name<input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder="Introlee" /></label>
        <p className="quiet">One project for each product that sends its agent runs here.</p>
        {error && <Problem text={error} />}
        <div className="actions"><button className="main" disabled={busy}>{busy ? 'Creating' : 'Create project'}</button></div>
      </form>
    </Dialog>
  )
}

export function App() {
  const [at, setAt] = useState(read)
  const me = useGet<{ user: string; projects: Project[] }>('/me')
  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const go = () => setAt(read())
    addEventListener('hashchange', go)
    return () => removeEventListener('hashchange', go)
  }, [])

  const list = me.data?.projects ?? []
  const project = list.find((p) => p.id === at.project) ?? (at.project ? undefined : list[0])
  useEffect(() => { document.title = `${PLACES[at.place].label}${project ? `, ${project.name}` : ''}, Code Hands AI` }, [at.place, project])

  const open = (p: Project, place: Place) => { me.again(); setAdding(false); location.hash = link(p.id, place) }
  const sample = async () => {
    setBusy(true); setError('')
    try { open(await call<Project>('POST', '/sample'), 'traces') } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }

  if (!me.data) return <main className="alone">{me.error ? <Problem text={me.error} again={me.again} /> : <p className="quiet" role="status">Opening</p>}</main>
  return (
    <div className="shell">
      <nav className="side" aria-label="Main">
        <a className="brand" href="#/"><img src="/icon.svg" alt="" width="34" height="34" />Code Hands AI</a>
        {list.length > 0 && (
          <label className="pick"><span className="sr">Project</span>
            <select value={project?.id ?? ''} onChange={(e) => { if (e.target.value === '+') setAdding(true); else location.hash = link(e.target.value, at.place) }}>
              {!project && <option value="">Choose a project</option>}
              {list.map((p) => <option key={p.id} value={p.id}>{p.name}{p.sample ? ' (sample)' : ''}</option>)}
              <option value="+">New project...</option>
            </select><Icon name="down" size={16} />
          </label>
        )}
        {project && ['Inspect', 'Set up'].map((group) => (
          <div className="group" key={group}><h2>{group}</h2>
            {(Object.keys(PLACES) as Place[]).filter((p) => PLACES[p].group === group).map((p) => (
              <a key={p} href={link(project.id, p)} aria-current={p === at.place ? 'page' : undefined}><Icon name={PLACES[p].icon} size={20} />{PLACES[p].label}</a>
            ))}
          </div>
        ))}
        <p className="who"><span aria-hidden="true">{me.data.user.slice(0, 2).toUpperCase()}</span>{me.data.user}</p>
      </nav>
      <main>
        {error && <Problem text={error} />}
        {project ? (
          at.place === 'connect' ? <Connect key={project.id} project={project} onNew={() => setAdding(true)} />
            : <Explorer key={`${project.id}/${at.place}`} project={project} place={at.place} trace={at.trace} onSample={sample} busy={busy} />
        ) : at.project && list.length > 0 ? <div className="empty"><h1>This project is not here</h1><p>It may have another address. Choose one at the left.</p></div> : (
          <div className="empty">
            <h1>See what your agents did</h1>
            <p>Your product sends each agent run here. You see its steps, what it cost and where it failed.</p>
            <div className="actions"><button className="main" onClick={() => setAdding(true)}><Icon name="plus" />New project</button><button disabled={busy} onClick={sample}><Icon name="flask" />{busy ? 'Loading sample data' : 'Look at sample data'}</button></div>
          </div>
        )}
      </main>
      {adding && <NewProject onClose={() => setAdding(false)} onMade={(p) => open(p, 'connect')} />}
    </div>
  )
}
