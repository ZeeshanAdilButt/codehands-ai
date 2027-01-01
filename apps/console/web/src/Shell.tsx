import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Guest, Hosted, POST, getTenant, setTenant, useGet, useHash } from './api'
import { useAttention } from './attention'
import { ChangePassword, FirstPasswordBanner } from './Account'
import { browserShell, notInBrowser } from './browser-shell'
import { ClientHome } from './ClientView'
import { SecurityDialog } from './Security'
import { workflowRows } from './screens/Workflows'
import { CLIENT_NAV, GROUPS, TABS, activeItem, navFor, needsBuilder, worksWithoutProject, type NavGroup, type NavItem } from './nav'
import { Palette, navCommands, type Command } from './Palette'
import { agencyRoute } from './Routes'
import { Projects, ProjectHeader, type ProjectsInfo } from './screens/Projects'
import { Avatar, Button, ConfirmHost, confirmDialog, Dialog, EmptyState, Card, ErrorBox, Field, Icon, IconButton, Loading, Input, KeyHint, Menu, ScreenError, Toaster, Tooltip, toast, useMedia, usePersisted, useScrollHints, type IconName, type MenuItem } from './ui'
import { WorkflowFolders } from './workflow-names'

interface Me {
  guest?: boolean
  user: { id: string; email: string; name: string }
  memberships: { id: string; role: string; tenantId: string | null; workspace?: { id: string; name: string } }[]
  version?: string
}

export const Logo = () => (
  <svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="var(--ink)" /><path d="M18 5L8 18h7l-1 9 10-13h-7z" fill="var(--bg)" /></svg>
)

type Theme = 'light' | 'dark' | 'auto'
function getTheme(): Theme {
  try {
    const t = localStorage.getItem('jiffy-theme')
    return t === 'light' || t === 'dark' ? t : 'auto'
  } catch {
    return 'auto'
  }
}

/** The version that runs in one browser tab: there is nobody to sign out, and everything it holds can be deleted at once. */
const startOver = async () => {
  if (await confirmDialog({ title: 'Delete everything and start over?', body: <p>Your workflows, runs, documents, answers, settings and API keys are deleted from this browser. They are stored nowhere else, so they cannot be brought back.</p>, confirmLabel: 'Delete everything', tone: 'danger' })) browserShell()!.startOver()
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 39)

const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))

const SHORTCUTS: [string, string[]][][] = [
  [['Open the command palette', ['Ctrl', 'K']], ['Open the command palette', ['/']], ['Show this list', ['?']], ['Close a dialog, drawer or menu', ['Esc']]] as [string, string[]][],
  [['Go to Home', ['g', 'h']], ['Go to Ask AI', ['g', 'a']], ['Go to Workflows', ['g', 'w']], ['Go to Runs', ['g', 'r']], ['Go to Review', ['g', 'q']], ['Go to Cost', ['g', 'c']]] as [string, string[]][],
  [['Full screen canvas', ['F']], ['Delete the selected step or arrow', ['Delete']], ['Undo a move or an arrow', ['Ctrl', 'Z']], ['Redo', ['Ctrl', 'Shift', 'Z']], ['Select several steps', ['Shift', 'drag']]] as [string, string[]][],
  [['Send an answer in Ask AI', ['Ctrl', 'Enter']]] as [string, string[]][],
]
const SHORTCUT_TITLES = ['Anywhere', 'Go to (press g, then the key)', 'On a canvas', 'Ask AI']

export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog title="Keyboard shortcuts" description="They work when you are not typing in a field." onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
      <div className="shortcuts">
        {SHORTCUTS.map((g, i) => (
          <div key={i} style={{ display: 'contents' }}>
            <h3>{SHORTCUT_TITLES[i]}</h3>
            {g.map(([label, keys]) => <div key={label + keys.join('')} style={{ display: 'contents' }}><span>{label}</span><KeyHint keys={keys} /></div>)}
          </div>
        ))}
      </div>
    </Dialog>
  )
}

function NewWorkspace({ onClose, onMade }: { onClose: () => void; onMade: (id: string, name: string) => void }) {
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string>()
  const id = slug(name)
  const make = async () => {
    if (id.length < 2) return setErr('Give the client a name of at least 2 letters.')
    setBusy(true)
    setErr(undefined)
    try {
      await POST('/v1/workspaces', { id, name: name.trim() })
      toast(`Workspace ${name.trim()} created.`)
      onMade(id, name.trim())
    } catch (e) {
      setErr((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <Dialog
      as="form" onSubmit={() => void make()} busy={busy} onClose={onClose} title="New client workspace" description="One workspace per client. Their data, runs and costs stay apart from every other client's."
      footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button variant="primary" type="submit" loading={busy} disabled={id.length < 2}>Create the workspace</Button></>}
    >
      <Field label="Client name" error={err} help={`Workspace id: ${id || '...'}. It is used in file paths, so it cannot change later.`}><Input type="text" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme Support" /></Field>
    </Dialog>
  )
}

/** The frame around every signed-in screen: navigation by task, switchers, command palette, phone bar, and the screen itself. */
/** On a phone the settings are a strip that scrolls sideways: the page you are on is moved into sight. */
const intoStrip = (a: HTMLAnchorElement | null) => { const nav = a?.parentElement; if (a && nav && nav.scrollWidth > nav.clientWidth) nav.scrollLeft = a.offsetLeft - nav.offsetLeft - (nav.clientWidth - a.offsetWidth) / 2 }

const MAX_LISTED = 6
/** Reads the folders of one workspace. It is mounted anew for another one, so a name never comes from the wrong one. */
function Folders({ path, onRead }: { path: string; onRead: (folders: any[] | undefined) => void }) {
  const folders = useGet<any[]>('/api/clients', { every: 20000 })
  // one that was just written is there as soon as its page is opened
  useEffect(() => { if (/^\/(clients|workflow)\//.test(path)) folders.reload() }, [path])
  useEffect(() => onRead(folders.data ?? (folders.error ? [] : undefined)), [folders.data, folders.error])
  useEffect(() => () => onRead(undefined), [])
  return null
}

/** The workflows of this workspace under their menu entry, so each of them is one click away, a new one too. */
function MyWorkflows({ hosted, hash, tenant, folders }: { hosted: boolean; hash: string; tenant: string; folders: any[] | undefined }) {
  const path = hash.split('?')[0]
  // both are of one workspace and the server refuses them without one, so they wait until the choice is made (right after sign-in it is not yet)
  const deployed = useGet<any[]>(tenant ? '/v1/workflows' : null, { every: 20000 })
  // one that was just written is there as soon as its page is opened
  useEffect(() => { if (/^\/(clients|workflow)\//.test(path)) { deployed.reload() } }, [path])
  if (!deployed.data || (!hosted && !folders)) return null
  const all = workflowRows(deployed.data, folders ?? [])
  const here = (w: (typeof all)[number]) => path === w.href.slice(1) || path === `/workflow/${encodeURIComponent(w.workflow)}`
  const busy = [...all].sort((a, b) => (b.summary?.runs ?? 0) - (a.summary?.runs ?? 0))
  // the open one is always listed, in the place it has in the alphabet
  const listed = new Set([...all.filter(here), ...busy.filter((w) => !here(w))].slice(0, MAX_LISTED).map((w) => w.key))
  return (
    <div className="nav-sub" role="group" aria-label="Your workflows">
      {all.filter((w) => listed.has(w.key)).map((w) => <a key={w.key} href={w.href} aria-current={here(w) ? 'true' : undefined} title={w.name}><span className="nav-label">{w.name}</span></a>)}
      {all.length > MAX_LISTED && <a href="#/workflows" className="nav-more"><span className="nav-label">All {all.length}</span></a>}
      {!hosted && <a href="#/ask" className="nav-more"><span className="nav-label">+ New workflow</span></a>}
    </div>
  )
}

export function Shell({ me, reloadMe }: { me: Me; reloadMe: () => Promise<void> }) {
  const hash = useHash()
  const [theme, setTheme] = useState(getTheme)
  const [menu, setMenu] = useState(false)
  const [railPref, setRail] = usePersisted('jiffy-rail', false)
  const [closed, setClosed] = usePersisted<string[]>('jiffy-nav-closed', [])
  const phone = useMedia('(max-width: 860px)')
  const rail = railPref && !phone
  const isAgency = me.memberships.some((m) => m.role.startsWith('agency-'))
  const isOwner = me.memberships.some((m) => m.role === 'agency-owner')
  const spaces = useGet<any[]>('/v1/workspaces')
  const [tenant, setT] = useState(getTenant())
  const [adding, setAdding] = useState(false)
  const [changing, setChanging] = useState(false)
  const [palette, setPalette] = useState(false)
  const [help, setHelp] = useState(false)
  const [security, setSecurity] = useState(false)
  // a hosted server has no builder routes: asked first, so nothing under /api is called where it does not exist
  const features = useGet<{ builder: boolean }>(isAgency ? '/v1/features' : null)
  const builder = features.data?.builder === true
  const hosted = features.data?.builder === false
  const about = useGet<any>(tenant && builder ? '/api/about' : null)
  const projectsGet = useGet<ProjectsInfo>(builder ? '/api/projects' : null)
  const desktop = !!projectsGet.data?.enabled
  const licence = !!about.data?.licence
  const projects = desktop ? { info: projectsGet.data!, reload: () => { projectsGet.reload(); about.reload() } } : undefined
  const mainRef = useRef<HTMLElement>(null)
  useScrollHints()
  const attention = useAttention(!!tenant, tenant, isAgency)
  const [folders, setFolders] = useState<any[]>()
  // a workspace just made may not be in the list yet, so it is kept here until the list catches up
  const [made, setMade] = useState<{ id: string; name: string }[]>([])

  const mine = me.memberships.filter((m) => m.tenantId)
  const listed: { id: string; name: string }[] = isAgency ? (spaces.data ?? []).map((w) => ({ id: w.id, name: w.name })) : mine.map((m) => ({ id: m.tenantId!, name: m.workspace?.name ?? m.tenantId! }))
  const options = isAgency ? [...listed, ...made.filter((m) => !listed.some((l) => l.id === m.id))] : listed
  useEffect(() => {
    if (!options.length) return
    if (!options.some((o) => o.id === tenant)) {
      const pick = options.find((o) => o.id === getTenant())?.id ?? options[0].id
      setTenant(pick)
      setT(pick)
    }
  }, [options.map((o) => o.id).join(','), tenant])
  // a link in a message names its workspace (`?workspace=`): switch to it, so the review it points at is there
  const wanted = new URLSearchParams(hash.split('?')[1] ?? '').get('workspace')
  useEffect(() => {
    if (wanted && options.some((o) => o.id === wanted)) {
      setTenant(wanted)
      setT(wanted)
    }
  }, [wanted, options.map((o) => o.id).join(',')])
  const choose = (id: string) => {
    setTenant(id)
    setT(id)
    location.hash = '/'
  }

  useEffect(() => {
    const r = document.documentElement
    if (theme === 'auto') r.removeAttribute('data-theme')
    else r.setAttribute('data-theme', theme)
    try {
      theme === 'auto' ? localStorage.removeItem('jiffy-theme') : localStorage.setItem('jiffy-theme', theme)
    } catch {
      /* storage can be blocked; the theme still applies for this visit */
    }
  }, [theme])
  useEffect(() => setMenu(false), [hash])
  // a dialog opening over the phone menu closes the menu, so the next tap does not land on it
  useEffect(() => { if (adding || changing || help || security) setMenu(false) }, [adding, changing, help, security])
  useEffect(() => { if (menu && phone) document.documentElement.classList.add('dialog-open'); return () => document.documentElement.classList.remove('dialog-open') }, [menu, phone])

  // the Home checklist asks for a new workspace; only the owner makes one
  useEffect(() => {
    const open = () => { if (isOwner) setAdding(true) }
    addEventListener('jiffy:new-workspace', open)
    return () => removeEventListener('jiffy:new-workspace', open)
  }, [isOwner])

  const signOut = async () => {
    await POST('/v1/auth/logout').catch(() => undefined)
    await reloadMe()
  }
  const cycleTheme = () => setTheme(theme === 'auto' ? 'dark' : theme === 'dark' ? 'light' : 'auto')

  const items = useMemo(() => (isAgency ? navFor({ owner: isOwner, desktop, hosted, licence }).filter((n) => !notInBrowser(n.path)) : CLIENT_NAV.filter((n) => n.who === 'agency' || me.memberships.some((m) => m.role === 'client-admin' && m.tenantId === tenant))), [isAgency, isOwner, desktop, hosted, licence, me.memberships, tenant])
  const [first, second] = hash.split('?')[0].split('/').filter(Boolean)
  const needProject = desktop && !projectsGet.data!.current && !worksWithoutProject(hash)
  const routed = isAgency && !needProject ? agencyRoute(hash, { owner: isOwner, tenant, projects, pro: desktop && licence ? about.data.workspace : undefined }) : undefined
  const currentKey = needProject ? '/projects' : isAgency ? routed!.key : first ? `/${first}` : '/'
  const current = isAgency ? activeItem(items, currentKey) : items.find((n) => n.path === currentKey || n.also?.includes(currentKey)) ?? items[0]
  // until the workspace of a link is the current one, its screen is not shown: it would ask the wrong workspace
  const view = isAgency && !features.data ? (features.error ? <ErrorBox error={features.error} onRetry={features.reload} /> : <Loading what="the console" />)
    : needProject ? <Projects info={projectsGet.data!} reload={projects!.reload} wanted={activeItem(items.filter((n) => n.path !== '/' && n.path !== '/projects'), hash)?.label} /> : wanted && wanted !== tenant && options.length ? (
    <Card flush><EmptyState icon="users" title="Another workspace">{options.some((o) => o.id === wanted) ? 'Opening it...' : 'This link is for a workspace your account has no seat in.'}</EmptyState></Card>
  ) : !tenant ? (
    <Card flush><EmptyState icon="users" title="No workspace yet">{isAgency ? 'Create the first client workspace with the New client workspace button in the sidebar.' : 'Your account has no workspace yet. Ask your agency.'}</EmptyState></Card>
  ) : isAgency ? (notInBrowser(hash) ? <Card flush><EmptyState icon="monitor" title="Not in the browser version">This part needs the desktop app or your own server.</EmptyState></Card> : hosted && needsBuilder(hash) ? <Card flush><EmptyState icon="monitor" title="This is done on your own machine">Building happens in the console on your own machine. This server runs the workflows and takes the reviews. Start the console there to open this screen.</EmptyState></Card> : routed!.el) : <ClientHome tab={first ?? 'overview'} id={second} admin={me.memberships.some((m) => m.role === 'client-admin' && m.tenantId === tenant)} workspace={tenant} />
  const wide = /^\/ask\/.+/.test(hash.split('?')[0])

  const currentSpace = options.find((o) => o.id === tenant)
  const openProject = useCallback(async (root: string) => {
    try {
      await POST('/api/projects/open', { root })
      projectsGet.reload()
      about.reload()
      location.hash = '/'
    } catch (e) {
      toast((e as Error).message, true)
    }
  }, [])

  /* commands for the palette: screens, then actions that make sense on this screen */
  const commands: Command[] = useMemo(() => {
    const acts: Command[] = []
    if (isAgency) {
      if (desktop) acts.push({ id: 'a:project', label: 'New project', group: 'Actions', icon: 'plus', keywords: 'create folder', run: () => { location.hash = '/projects' } })
      if (!hosted) acts.push({ id: 'a:interview', label: 'New interview', group: 'Actions', icon: 'sparkles', keywords: 'ask ai build describe start', run: () => { location.hash = '/ask' } })
      if (isOwner) acts.push({ id: 'a:workspace', label: 'New client workspace', group: 'Actions', icon: 'plus', keywords: 'client create', run: () => setAdding(true) })
    }
    if (document.querySelector('.stage')) acts.push({ id: 'a:full', label: 'Open full screen canvas', group: 'Actions', icon: 'expand', hint: 'F', keywords: 'fullscreen workflow picture', run: () => dispatchEvent(new CustomEvent('jiffy:fullscreen')) })
    acts.push(
      { id: 'a:theme', label: `Change the theme (now ${theme})`, group: 'Actions', icon: 'moon', keywords: 'dark light auto', run: cycleTheme },
      { id: 'a:keys', label: 'Show keyboard shortcuts', group: 'Actions', icon: 'keyboard', hint: '?', run: () => setHelp(true) },
    )
    if (browserShell()) acts.push({ id: 'a:over', label: 'Start over', group: 'Actions', icon: 'trash', keywords: 'delete clear reset everything', run: () => void startOver() })
    else if (!desktop) acts.push({ id: 'a:out', label: 'Sign out', group: 'Actions', icon: 'logout', run: () => void signOut() })
    const tabs: Command[] = isAgency ? TABS.map((t) => ({ id: `t:${t.path}`, label: t.label, group: 'Go to', icon: 'gauge', keywords: t.keywords, run: () => { location.hash = t.path } })) : []
    return [...navCommands(items), ...tabs, ...acts]
  }, [items, isAgency, isOwner, desktop, hosted, theme, palette])

  /* keyboard: Ctrl+K and / open the palette, ? the help, g then a letter goes somewhere */
  const gAt = useRef(0)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const dialogOpen = !!document.querySelector('.modal, .palette-scrim')
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); if (!document.querySelector('.modal')) setPalette((p) => !p); return }
      if (e.ctrlKey || e.metaKey || e.altKey || typing(e.target) || dialogOpen) return
      if (e.key === '/') { e.preventDefault(); setPalette(true) }
      else if (e.key === '?') { e.preventDefault(); setHelp(true) }
      else if (e.key === 'g' && !e.repeat) gAt.current = Date.now()
      else if (Date.now() - gAt.current < 1200) {
        const hit = items.find((n) => n.go === e.key)
        gAt.current = 0
        if (hit) { e.preventDefault(); location.hash = hit.path }
      }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [items])
  useEffect(() => { if (menu) { const k = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(false); addEventListener('keydown', k); return () => removeEventListener('keydown', k) } }, [menu])

  // going to a screen opens its group once; after that the heading can close it, also while that screen is shown
  const shown = useRef(first)
  useEffect(() => {
    if (shown.current === first) return
    shown.current = first
    if (current && closed.includes(current.group)) setClosed(closed.filter((g) => g !== current.group))
  }, [first])
  const toggleGroup = (g: string) => setClosed(closed.includes(g) ? closed.filter((x) => x !== g) : [...closed, g])
  const badgeOf = (n: NavItem) => (n.badge === 'reviews' ? attention.reviews : n.badge === 'alerts' ? attention.alerts : 0)

  const switcherItems: MenuItem[] = [
    { label: isAgency ? 'Client workspace' : 'Your workspace', heading: true },
    ...options.map((o) => ({ id: o.id, label: o.name, checked: o.id === tenant, onSelect: () => choose(o.id) })),
    ...(isOwner ? [{ label: '', separator: true } as MenuItem, { label: 'New client workspace', icon: 'plus' as const, onSelect: () => setAdding(true) }] : []),
  ]
  const projectItems: MenuItem[] = desktop ? [
    { label: 'Projects', heading: true },
    ...(projectsGet.data!.recent.slice(0, 6).map((p) => ({ id: p.root, label: p.name, checked: p.root === projectsGet.data!.current?.root, onSelect: () => void openProject(p.root) }))),
    { label: '', separator: true }, { label: 'All projects', icon: 'folder', href: '#/projects' },
  ] : []
  const themeItems: MenuItem[] = [
    { label: 'Theme', heading: true },
    ...(['auto', 'light', 'dark'] as Theme[]).map((t) => ({ id: t, label: t === 'auto' ? 'Match my system' : t === 'light' ? 'Light' : 'Dark', icon: (t === 'auto' ? 'monitor' : t === 'light' ? 'sun' : 'moon') as 'monitor', checked: theme === t, onSelect: () => setTheme(t) })),
    { label: '', separator: true },
    { label: 'Keyboard shortcuts', icon: 'keyboard', hint: '?', onSelect: () => setHelp(true) },
    ...(me.guest ? [{ label: 'Leave the guest visit', icon: 'logout' as const, onSelect: () => void signOut() }] : browserShell() ? [{ label: 'Start over', icon: 'trash' as const, danger: true, onSelect: () => void startOver() }] : !desktop ? [{ label: 'Sign-in and security', icon: 'lock' as const, onSelect: () => setSecurity(true) }, { label: 'Change password', icon: 'key' as const, onSelect: () => setChanging(true) }, { label: 'Sign out', icon: 'logout' as const, danger: true, onSelect: () => void signOut() }] : []),
    ...(me.version ? [{ label: `Version ${me.version}`, heading: true } as MenuItem] : []),
    ...(about.data?.boxIsolation === false ? [{ label: 'Step isolation is off', heading: true } as MenuItem] : []),
  ]

  const navLink = (n: NavItem) => {
    const count = badgeOf(n)
    const a = (
      <a key={n.path} href={`#${n.path}`} aria-current={current?.path === n.path ? 'page' : undefined} aria-label={rail && count ? `${n.label}, ${count} waiting` : rail ? n.label : undefined}>
        <Icon name={n.icon as IconName} size={17} />
        <span className="nav-label">{n.label}</span>
        {count > 0 && <span className={`count ${n.badge === 'alerts' ? 'quiet' : ''}`} aria-label={`${count} waiting`}>{count > 99 ? '99+' : count}</span>}
        {count > 0 && <span className="nav-badge-dot" aria-hidden="true" />}
      </a>
    )
    return rail ? <Tooltip key={n.path} text={count ? `${n.label} (${count})` : n.label} side="right">{a}</Tooltip> : a
  }
  // what is set up once is one entry here, with its own list beside the page; a client has too few screens to need that
  const settings = isAgency ? items.filter((n) => n.group === 'Settings') : []
  const inSettings = current?.group === 'Settings' && settings.length > 0
  const grouped = GROUPS.filter((g) => !(isAgency && g === 'Settings')).map((g) => [g, items.filter((n) => n.group === g && !n.aside)] as [NavGroup, NavItem[]]).filter(([, l]) => l.length)
  const settingsA = settings.length > 0 && <a href={`#${settings[0].path}`} aria-current={inSettings ? 'page' : undefined} aria-label={rail ? 'Settings' : undefined}><Icon name="settings" size={17} /><span className="nav-label">Settings</span></a>
  const settingsLink = settingsA && (rail ? <Tooltip text="Settings" side="right">{settingsA}</Tooltip> : settingsA)
  const waiting = attention.reviews + attention.alerts

  const bottom: { path?: string; label: string; icon: Parameters<typeof Icon>[0]['name']; badge?: number; onClick?: () => void }[] = isAgency
    ? [{ path: '/', label: 'Home', icon: 'home' }, hosted ? { path: '/workflows', label: 'Workflows', icon: 'workflow' } : { path: '/ask', label: 'Ask AI', icon: 'sparkles' }, { path: '/runs', label: 'Runs', icon: 'play' }, { path: '/review', label: 'Review', icon: 'inbox', badge: attention.reviews }, { label: 'More', icon: 'menu', onClick: () => setMenu(true) }]
    : [{ path: '/', label: 'Overview', icon: 'home' }, { path: '/runs', label: 'Runs', icon: 'play' }, { path: '/review', label: 'Waiting', icon: 'inbox', badge: attention.reviews }, { path: '/costs', label: 'Costs', icon: 'coins' }, { label: 'More', icon: 'menu', onClick: () => setMenu(true) }]

  return (
    <WorkflowFolders.Provider value={hosted ? [] : folders}>
    <div className={`shell ${rail ? 'rail' : ''}`}>
      {builder && !!tenant && <Folders key={`${tenant} ${projectsGet.data?.current?.key ?? ''}`} path={hash.split('?')[0]} onRead={setFolders} />}
      <button className="skip" onClick={() => mainRef.current?.focus()}>Skip to the page</button>
      <header className="topbar">
        <IconButton icon="menu" label="Open the menu" aria-expanded={menu} onClick={() => setMenu(true)} tip={false} />
        <a className="brand" href="#/"><Logo /><span>Code Hands AI</span></a>
        <IconButton icon="search" label="Search and jump to" onClick={() => setPalette(true)} tip={false} />
      </header>
      {menu && <div className="scrim" onClick={() => setMenu(false)} />}
      <aside className={`side ${menu ? 'open' : ''}`} aria-label="Main navigation" {...(phone && !menu ? { inert: true } : {})}>
        <div className="side-top">
          <a className="brand" href="#/" aria-label="Code Hands AI home"><Logo /><span>Code Hands AI</span></a>
          {phone ? <IconButton icon="x" label="Close the menu" onClick={() => setMenu(false)} tip={false} /> : <IconButton icon="panelLeft" label={rail ? 'Expand the sidebar' : 'Collapse the sidebar'} size="sm" onClick={() => setRail(!railPref)} />}
        </div>
        <div className="side-scroll">
          <div className="col" style={{ gap: 'var(--s2)' }}>
            {rail ? (
              <Tooltip text={`Client: ${currentSpace?.name ?? '...'}`} side="right"><span style={{ display: 'flex', width: '100%' }}><Menu label="Switch client workspace" items={switcherItems} triggerClass="switcher" trigger={<Avatar name={currentSpace?.name ?? '?'} />} /></span></Tooltip>
            ) : (
              <Menu label={isAgency ? 'Switch client workspace' : 'Your workspace'} items={switcherItems} triggerClass="switcher"
                trigger={<><Avatar name={currentSpace?.name ?? '?'} /><span className="grow"><span className="sw-label">{isAgency ? 'Client' : 'Workspace'}</span><span className="sw-name">{currentSpace?.name ?? 'Loading'}</span></span>{(options.length > 1 || isOwner) && <Icon name="chevronsUpDown" size={14} />}</>} />
            )}
            {desktop && !rail && (
              <Menu label="Switch project" items={projectItems} triggerClass="switcher"
                trigger={<><span className="avatar" style={{ width: 28, height: 28, }}><Icon name="folder" size={15} /></span><span className="grow"><span className="sw-label">Project</span><span className="sw-name">{projectsGet.data!.current?.name ?? 'None open'}</span></span><Icon name="chevronsUpDown" size={14} /></>} />
            )}
            {isAgency && (
              <button className="jump" onClick={() => setPalette(true)} aria-label="Search and jump to" aria-keyshortcuts="Control+K">
                <Icon name="search" size={16} /><span className="grow">Search or jump to</span><KeyHint keys={['Ctrl', 'K']} />
              </button>
            )}
          </div>
          <nav className="nav" aria-label="Screens">
            {grouped.map(([g, list]) => {
              const plain = g === 'Home' || !isAgency
              const open = plain || rail || !closed.includes(g)
              return (
                <div key={g} className="nav-group">
                  {!plain && (rail ? <div className="nav-rule" role="separator" /> : (
                    <button className="nav-group-head" aria-expanded={open} onClick={() => toggleGroup(g)}>
                      <span>{g}</span><Icon name="chevronDown" size={12} />
                    </button>
                  ))}
                  {open && list.map((n) => (n.path === '/workflows' && !rail ? <Fragment key={n.path}>{navLink(n)}<MyWorkflows key={`${tenant} ${projectsGet.data?.current?.key ?? ''}`} hosted={hosted} hash={hash} tenant={tenant} folders={folders} /></Fragment> : navLink(n)))}
                </div>
              )
            })}
          </nav>
        </div>
        <div className="side-foot">
          {settings.length > 0 && <nav className="nav" aria-label="Set-up">{settingsLink}</nav>}
          <Menu label="Account and theme" items={themeItems} triggerClass="userbtn" align="start" width={248}
            trigger={<><Avatar name={me.user.name || me.user.email} /><span className="who"><b>{me.user.name || me.user.email}</b><span>{desktop ? 'This computer' : browserShell() ? 'Stored in this browser' : me.guest ? 'Sample data' : me.user.email}</span></span><Icon name="more" size={16} /></>} />
        </div>
      </aside>

      <div className="content">
        <main id="main" ref={mainRef} tabIndex={-1} className={`main ${wide ? 'wide' : ''}`} key={`${tenant}:${projectsGet.data?.current?.key ?? ''}:${currentKey}:${wide ? first + second : ''}`}>
          {/* Projects shows the same project, with the same buttons */}
          {desktop && !!projectsGet.data!.current && current?.path !== '/projects' && <ProjectHeader info={projectsGet.data!} />}
          {!desktop && about.data?.firstLoginPending && <FirstPasswordBanner onChange={() => setChanging(true)} />}
          <Hosted.Provider value={hosted}><Guest.Provider value={me.guest === true}>{inSettings ? (
            <div className="settings">
              <nav className="settings-nav" aria-label="Settings">{settings.map((n) => <a key={n.path} ref={current?.path === n.path ? intoStrip : undefined} href={`#${n.path}`} aria-current={current?.path === n.path ? 'page' : undefined}>{n.label}</a>)}</nav>
              <div className="page-in"><ScreenError at={hash}>{view}</ScreenError></div>
            </div>
          ) : <ScreenError at={hash}>{view}</ScreenError>}</Guest.Provider></Hosted.Provider>
        </main>
      </div>

      <nav className="bottombar" aria-label="Quick links">
        {bottom.map((b) => b.path ? (
          <a key={b.label} href={`#${b.path}`} aria-current={current?.path === b.path ? 'page' : undefined}><Icon name={b.icon} size={20} />{b.label}{!!b.badge && <span className="count" aria-label={`${b.badge} waiting`}>{b.badge}</span>}</a>
        ) : (
          <button key={b.label} onClick={b.onClick} aria-expanded={menu}><Icon name={b.icon} size={20} />{b.label}{waiting > attention.reviews && <span className="count" aria-label={`${waiting - attention.reviews} waiting`}>{waiting - attention.reviews}</span>}</button>
        ))}
      </nav>

      {palette && <Palette commands={commands} hosted={hosted || !isAgency} projects={desktop ? projectsGet.data!.recent : []} openProject={(r) => void openProject(r)} onClose={() => setPalette(false)} />}
      {help && <ShortcutsDialog onClose={() => setHelp(false)} />}
      {security && <SecurityDialog onClose={() => setSecurity(false)} />}
      {changing && <ChangePassword first={!!about.data?.firstLoginPending} onClose={() => setChanging(false)} onDone={() => { setChanging(false); about.reload() }} />}
      {adding && <NewWorkspace onClose={() => setAdding(false)} onMade={(id, name) => { setAdding(false); setMade([...made, { id, name }]); spaces.reload(); choose(id) }} />}
      <Toaster />
      <ConfirmHost />
    </div>
    </WorkflowFolders.Provider>
  )
}
