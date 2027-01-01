
/**
 * The navigation, grouped by what a person comes to do. The everyday places are first with no heading, then Build, then Operate.
 * What is set up once is in Settings: one entry in the sidebar that opens its own side list. Pure data and pure functions, so the
 * grouping, the highlighted item and the command palette search can be tested without a browser.
 */
export type NavGroup = 'Home' | 'Build' | 'Operate' | 'Settings'
export interface NavItem {
  path: string
  label: string
  /** The name of an icon in icons.tsx. */
  icon: string
  group: NavGroup
  /** `owner` items are for the agency owner only; `desktop` items exist only in the desktop app. */
  who: 'agency' | 'owner'
  desktop?: boolean
  /** Only where people sign in: the desktop app has no sign-in of its own. */
  web?: boolean
  /** Only in an app that was told who sells its licence. */
  licence?: boolean
  /** Needs the builder, which only the console on the owner's machine has. */
  builder?: boolean
  /** Found by search and by the screens that need it, and not in the side menu. */
  aside?: boolean
  /** Other paths that keep this item highlighted. */
  also?: string[]
  badge?: 'reviews' | 'alerts'
  keywords?: string
  /** A key after `g` that jumps here. */
  go?: string
}

export const GROUPS: NavGroup[] = ['Home', 'Build', 'Operate', 'Settings']

export const NAV: NavItem[] = [
  { path: '/', label: 'Home', icon: 'home', group: 'Home', who: 'agency', go: 'h', keywords: 'start overview checklist' },
  { path: '/runs', label: 'Runs', icon: 'play', group: 'Home', who: 'agency', go: 'r', keywords: 'executions history' },
  { path: '/review', label: 'Review', icon: 'inbox', group: 'Home', who: 'agency', badge: 'reviews', go: 'q', keywords: 'queue approve waiting people' },
  { path: '/projects', label: 'Projects', icon: 'folder', group: 'Build', who: 'agency', aside: true, desktop: true, builder: true, go: 'p', keywords: 'folder repository git' },
  { path: '/ask', label: 'Ask AI', icon: 'sparkles', group: 'Build', who: 'agency', builder: true, go: 'a', keywords: 'interview build describe' },
  { path: '/blueprints', label: 'Blueprints', icon: 'layout', group: 'Build', who: 'agency', aside: true, builder: true, go: 'b', keywords: 'templates ready made' },
  { path: '/workflows', label: 'Workflows', icon: 'workflow', group: 'Build', who: 'agency', go: 'w', also: ['/workflow', '/clients'], keywords: 'canvas client folders steps boxes' },
  { path: '/playground', label: 'Playground', icon: 'flask', group: 'Build', who: 'agency', aside: true, builder: true, go: 'y', keywords: 'try run test change prompt model compare rerun experiment' },
  { path: '/prompts', label: 'Prompts', icon: 'file', group: 'Build', who: 'agency', go: 'm', keywords: 'text versions wording history preview pass rate' },
  { path: '/data', label: 'Data', icon: 'database', group: 'Build', who: 'agency', keywords: 'tables rows entities models schema database orders records erp' },
  { path: '/knowledge', label: 'Knowledge', icon: 'search', group: 'Build', who: 'agency', keywords: 'documents rag embedding vector chunk bm25 keyword search help articles policies pdf files faq' },
  { path: '/assistants', label: 'Assistants', icon: 'send', group: 'Build', who: 'agency', keywords: 'chat conversation answer sources handover person test chat bot help desk' },
  { path: '/customers', label: 'Customers', icon: 'user', group: 'Build', who: 'agency', go: 'u', keywords: 'mail domain recognise tone values own workflow' },
  { path: '/deployments', label: 'Deployments', icon: 'rocket', group: 'Operate', who: 'agency', go: 'd', keywords: 'live draft staging labels rollback version' },
  { path: '/tests', label: 'Tests', icon: 'flask', group: 'Operate', who: 'agency', go: 't', keywords: 'cases score' },
  { path: '/judges', label: 'Quality', icon: 'gauge', group: 'Operate', who: 'agency', also: ['/proposals', '/feedback'], keywords: 'judges prompt proposals prompt versions pass rate feedback corrections' },
  { path: '/schedules', label: 'Schedules', icon: 'clock', group: 'Operate', who: 'agency', go: 's', keywords: 'cron interval' },
  { path: '/alerts', label: 'Alerts', icon: 'bell', group: 'Operate', who: 'agency', badge: 'alerts', keywords: 'rules failing email slack notify reviewers' },
  { path: '/cost', label: 'Cost', icon: 'coins', group: 'Operate', who: 'agency', go: 'c', keywords: 'budget spend money' },
  { path: '/setup', label: 'Setup', icon: 'check', group: 'Settings', who: 'agency', keywords: 'checklist first steps getting started' },
  { path: '/connections', label: 'Connections', icon: 'plug', group: 'Settings', who: 'agency', keywords: 'connectors secrets gmail erp' },
  { path: '/models', label: 'Models', icon: 'cpu', group: 'Settings', who: 'agency' },
  { path: '/memory', label: 'Memory', icon: 'database', group: 'Settings', who: 'agency', keywords: 'rules facts' },
  { path: '/people', label: 'People', icon: 'users', group: 'Settings', who: 'owner', keywords: 'invite team access' },
  { path: '/api-keys', label: 'API keys', icon: 'key', group: 'Settings', who: 'owner', keywords: 'other products scopes token secret revoke shop portal widget external' },
  { path: '/security', label: 'Security', icon: 'lock', group: 'Settings', who: 'owner', web: true, keywords: 'two-step two factor sign-in log audit reset' },
  { path: '/retention', label: 'Data retention', icon: 'trash', group: 'Settings', who: 'owner', keywords: 'keep delete remove purge old data days privacy' },
  { path: '/settings', label: 'AI settings', icon: 'settings', group: 'Settings', who: 'owner', builder: true, keywords: 'provider key claude codex billing login' },
  { path: '/database', label: 'Database', icon: 'server', group: 'Settings', who: 'owner', builder: true, keywords: 'postgres connection string storage' },
  { path: '/licence', label: 'Licence', icon: 'key', group: 'Settings', who: 'owner', desktop: true, licence: true, builder: true, keywords: 'license key activate pro polar buy' },
]

/** Views that are a tab of another screen, so the command palette still finds them by their own name. */
export const TABS: { path: string; label: string; keywords: string }[] = [
  { path: '/feedback', label: 'Corrections', keywords: 'feedback reviews learned quality' },
  { path: '/proposals', label: 'Prompt proposals', keywords: 'suggested rewrite quality' },
]

/** What a client sees: their own workspace only. */
export const CLIENT_NAV: NavItem[] = [
  { path: '/', label: 'Overview', icon: 'home', group: 'Home', who: 'agency', also: ['/overview'] },
  { path: '/runs', label: 'Runs', icon: 'play', group: 'Operate', who: 'agency' },
  { path: '/review', label: 'Waiting for you', icon: 'inbox', group: 'Operate', who: 'agency', badge: 'reviews' },
  { path: '/costs', label: 'Costs', icon: 'coins', group: 'Operate', who: 'agency', also: ['/cost'] },
  { path: '/people', label: 'People', icon: 'users', group: 'Settings', who: 'owner' },
]

export function navFor(o: { owner: boolean; desktop: boolean; hosted?: boolean; licence?: boolean }): NavItem[] {
  return NAV.filter((n) => (n.who === 'agency' || o.owner) && (!n.desktop || o.desktop) && (!n.licence || o.licence) && !(n.web && o.desktop) && !(o.hosted && n.builder))
}

/** A screen address that cannot work on a hosted server, which has no builder. */
export const needsBuilder = (address: string): boolean => {
  const first = address.split('?')[0].split('/').filter(Boolean)[0] ?? ''
  return first === 'clients' || NAV.some((n) => n.builder && n.path === '/' + first)
}

/** Desktop: what can be opened before a project is. The settings and the blueprints are not part of a project folder. */
export const worksWithoutProject = (address: string): boolean => {
  const path = '/' + (address.split('?')[0].split('/').filter(Boolean)[0] ?? '')
  return path === '/blueprints' || NAV.some((n) => n.group === 'Settings' && n.path === path)
}

/** The nav item a screen address belongs to (`/workflow/x` is Workflows, `/proposals` is Quality). */
export function activeItem(items: NavItem[], address: string): NavItem | undefined {
  const path = '/' + (address.split('?')[0].split('/').filter(Boolean)[0] ?? '')
  return items.find((n) => n.path === path || n.also?.includes(path))
}

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)

/**
 * Orders the palette's choices for what was typed. Every typed word has to match; a label that starts with it ranks first,
 * then a word of the label that starts with it, then anywhere in the label, then the extra keywords.
 */
export function rankCommands<T extends { label: string; keywords?: string; group?: string }>(items: T[], query: string): T[] {
  const q = words(query)
  if (!q.length) return items
  const scored: [number, number, T][] = []
  items.forEach((it, i) => {
    const label = it.label.toLowerCase()
    const lw = words(it.label)
    let total = 0
    for (const t of q) {
      let s: number
      if (label.startsWith(t)) s = 0
      else if (lw.some((w) => w.startsWith(t))) s = 1
      else if (label.includes(t)) s = 2
      else if ((it.keywords ?? '').toLowerCase().includes(t) || (it.group ?? '').toLowerCase().startsWith(t)) s = 3
      else return
      total += s
    }
    scored.push([total, i, it])
  })
  return scored.sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2])
}