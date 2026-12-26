import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { GET } from './api'
import { Icon, KeyHint, useDialog, type IconName } from './ui'
import { rankCommands, type NavItem } from './nav'
import { useWorkflowNames } from './workflow-names'

export interface Command { id: string; label: string; group: string; icon: IconName; hint?: string; keywords?: string; run: () => void }

/** Pulls the things a person may want to jump to (projects, workflows, recent runs, interviews) when the palette opens. */
function useTargets(on: boolean, o: { projects: { name: string; root: string }[]; openProject: (root: string) => void; hosted?: boolean }) {
  const { nameOf } = useWorkflowNames()
  const [items, setItems] = useState<Command[]>([])
  useEffect(() => {
    if (!on) return
    let alive = true
    const go = (p: string) => () => { location.hash = p }
    void Promise.all([
      GET<any[]>('/v1/workflows').catch(() => []),
      GET<any[]>('/v1/runs?limit=8').catch(() => []),
      o.hosted ? Promise.resolve([] as any[]) : GET<any[]>('/api/interviews').catch(() => []),
      o.hosted ? Promise.resolve([] as any[]) : GET<any[]>('/api/clients').catch(() => []),
    ]).then(([wf, runs, ivs, clients]) => {
      if (!alive) return
      setItems([
        ...o.projects.map((p) => ({ id: `p:${p.root}`, label: p.name, group: 'Projects', icon: 'folder' as const, hint: 'Open project', run: () => o.openProject(p.root) })),
        ...wf.map((w) => ({ id: `w:${w.name}`, label: nameOf(w.name), keywords: w.name, group: 'Workflows', icon: 'workflow' as const, hint: 'Workflow', run: go(`/workflow/${w.name}`) })),
        ...clients.map((c) => ({ id: `c:${c.name}`, label: c.name, group: 'Client folders', icon: 'folder' as const, hint: 'Client folder', run: go(`/clients/${c.name}`) })),
        ...runs.map((r) => ({ id: `r:${r.id}`, label: `${nameOf(r.workflow)} run ${String(r.id).slice(-6)}`, group: 'Runs', icon: 'play' as const, hint: r.status, keywords: r.id, run: go(`/runs/${r.id}`) })),
        ...ivs.map((i) => ({ id: `i:${i.id}`, label: i.title, group: 'Interviews', icon: 'sparkles' as const, hint: 'Ask AI', run: go(`/ask/${i.id}`) })),
      ])
    })
    return () => { alive = false }
  }, [on])
  return items
}

export function navCommands(items: NavItem[]): Command[] {
  return items.map((n) => ({ id: `n:${n.path}`, label: n.label, group: 'Go to', icon: n.icon as IconName, keywords: n.keywords, hint: n.go ? `g ${n.go}` : undefined, run: () => { location.hash = n.path } }))
}

/**
 * Ctrl+K or `/`: type to jump to any screen, project, workflow, run or interview, or to run an action. Arrow keys choose, Enter
 * runs, Esc closes. It is a combobox with a list, so screen readers announce the highlighted choice.
 */
export function Palette({ commands, hosted, projects, openProject, onClose }: { commands: Command[]; hosted?: boolean; projects: { name: string; root: string }[]; openProject: (root: string) => void; onClose: () => void }) {
  const ref = useDialog<HTMLDivElement>()
  const [q, setQ] = useState('')
  const [at, setAt] = useState(0)
  const id = useId()
  const listRef = useRef<HTMLDivElement>(null)
  const targets = useTargets(true, { projects, openProject, hosted })
  const all = useMemo(() => [...commands, ...targets], [commands, targets])
  const shown = useMemo(() => rankCommands(all, q).slice(0, 40), [all, q])
  useEffect(() => setAt(0), [q])
  useEffect(() => { listRef.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }) }, [at])
  const run = (c?: Command) => { if (!c) return; onClose(); c.run() }
  const key = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setAt((a) => Math.min(shown.length - 1, a + 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((a) => Math.max(0, a - 1)) }
    else if (e.key === 'Enter') { e.preventDefault(); run(shown[at]) }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose() }
  }
  let last = ''
  return createPortal(
    <div className="palette-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} className="palette-box" role="dialog" aria-modal="true" aria-label="Command palette" onKeyDown={key}>
        <div className="palette-input">
          <Icon name="search" size={18} />
          <input
            autoFocus type="text" role="combobox" aria-expanded="true" aria-controls={`${id}-list`} aria-activedescendant={shown[at] ? `${id}-${at}` : undefined} aria-label="Search screens, workflows, runs and actions"
            placeholder="Jump to a screen, workflow or run, or run an action" value={q} onChange={(e) => setQ(e.target.value)} autoComplete="off" spellCheck={false}
          />
        </div>
        <div className="palette-list" id={`${id}-list`} role="listbox" aria-label="Results" ref={listRef}>
          {shown.length === 0 && <div className="empty" style={{ padding: 'var(--s5)' }}>Nothing matches &ldquo;{q}&rdquo;.</div>}
          {shown.map((c, i) => {
            const head = c.group !== last
            last = c.group
            return (
              <div key={c.id}>
                {head && !q && <div className="palette-group" role="presentation">{c.group}</div>}
                <div id={`${id}-${i}`} role="option" aria-selected={i === at} className="palette-item" onMouseMove={() => at !== i && setAt(i)} onClick={() => run(c)}>
                  <Icon name={c.icon} /><span className="pi-label">{c.label}</span>{(c.hint || q) && <span className="pi-hint">{q ? `${c.group}${c.hint ? ` · ${c.hint}` : ''}` : c.hint}</span>}
                </div>
              </div>
            )
          })}
        </div>
        <div className="palette-foot"><span><KeyHint keys="Up Down" /> choose</span><span><KeyHint keys="Enter" /> open</span><span><KeyHint keys="Esc" /> close</span></div>
      </div>
    </div>,
    document.fullscreenElement ?? document.body,
  )
}
