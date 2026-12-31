/**
 * The setup list, under Settings. Home shows the way to a first workflow from the same steps. It follows real state, not clicks: each step is done when the thing it asks for exists.
 * Pure, so the rules can be tested.
 */
export interface HomeFacts {
  /** At least one AI provider other than the scripted test one is ready. */
  aiReady: boolean
  /** Desktop: a project is open. Browser: a client workspace exists. */
  hasProject: boolean
  desktop: boolean
  /** It runs in one browser tab, with no server and no programs beside it. */
  browser?: boolean
  interviews: number
  /** Interviews whose files were generated, or client folders that exist. */
  generated: number
  /** A client folder with an accepted build, or client folders where no box needs code. */
  builtBox: boolean
  /** A client folder's workflow is deployed and has at least one run. */
  ranSample: boolean
  /** A workflow of a client workspace (not the Demo one) has a live label. */
  live: boolean
  /** The workflow the "run a test" step goes to: the first client folder's, else the first deployed one. Its page has the Run a test card. */
  runTarget?: string
}

export interface Step { id: string; title: string; why: string; done: boolean; href: string; cta: string; /** A window event that does the step, in place of going to `href`. */ event?: string }

export function checklist(f: HomeFacts): Step[] {
  return [
    { id: 'ai', title: 'Connect an AI provider', why: f.browser ? 'Ask AI needs an API key of your own. It stays in this browser. The sample workflow runs without one.' : 'Ask AI needs one to talk to. You also see which login is billed: your API key or your Claude or Codex subscription.', done: f.aiReady, href: '#/settings', cta: 'Open AI settings' },
    f.desktop
      ? { id: 'project', title: 'Create or open a project', why: 'A project is a folder with its own git history. Everything you build is saved in it.', done: f.hasProject, href: '#/projects', cta: 'Open projects' }
      : { id: 'project', title: 'Pick a client workspace', why: 'One workspace per client keeps their data, runs and costs apart. The Demo workspace is sample data: make one for your client, or choose it in the sidebar.', done: f.hasProject, href: '#/', cta: 'New client workspace', event: 'jiffy:new-workspace' },
    { id: 'interview', title: 'Describe your work', why: 'Say in your own words what comes in, what happens to it and what goes out. Ask AI asks about the rest.', done: f.interviews > 0, href: '#/ask', cta: 'Describe your work' },
    { id: 'generate', title: 'Generate the files', why: 'When enough is known, Ask AI writes the workflow, the data shapes, the prompts and the tests for you to read.', done: f.generated > 0, href: '#/ask', cta: 'Continue in Ask AI' },
    ...(f.browser ? [] : [{ id: 'build', title: 'Build the steps that need code', why: 'A step the library does not have is written by AI in a safe copy. You read the change before anything is accepted.', done: f.builtBox, href: '#/workflows', cta: 'Open workflows' }]),
    { id: 'run', title: 'Run a test of a workflow', why: 'Press Run a test on a workflow. It deploys a draft if needed and runs one sample. A real model may incur charges.', done: f.ranSample, href: f.runTarget ? `#/workflow/${encodeURIComponent(f.runTarget)}?test=1` : '#/workflows', cta: f.runTarget ? 'Run a test' : 'Open workflows' },
    { id: 'live', title: 'Make it live', why: 'Put the version you tested on live, on the Deployments screen. For a client who signs in, use Download for the server on the client folder page.', done: f.live, href: '#/deployments', cta: 'Open Deployments' },
  ]
}

/** What a server owner has to do before a client can use it. All of it is read from the /v1 routes. */
export interface ServerFacts {
  hasWorkspace: boolean
  imported: boolean
  /** The systems the workflow asks for, and the live connections the workspace has. */
  wanted: string[]
  connected: string[]
  live: boolean
  /** A client has a seat or an invitation in this workspace. */
  invited: boolean
}

export function serverChecklist(f: ServerFacts): Step[] {
  const missing = f.wanted.filter((n) => !f.connected.includes(n))
  const connect: Step = { id: 'connect', title: 'Connect its systems', why: missing.length ? `The workflow asks for: ${missing.join(', ')}.` : 'Set up the systems the workflow asks for.', done: f.imported && !missing.length, href: '#/connections', cta: 'Open Connections' }
  return [
    { id: 'workspace', title: 'Make a client workspace', why: 'One workspace per client keeps their data, runs and costs apart.', done: f.hasWorkspace, href: '#/', cta: 'New client workspace', event: 'jiffy:new-workspace' },
    { id: 'import', title: 'Import a workflow', why: 'On your own computer, press Download for the server on the client folder page. Then import that file here.', done: f.imported, href: '#/deployments', cta: 'Open Deployments' },
    ...(f.imported && !f.wanted.length ? [] : [connect]),
    { id: 'live', title: 'Make it live', why: 'Live runs start from the version labelled live.', done: f.live, href: '#/deployments', cta: 'Open Deployments' },
    { id: 'invite', title: 'Invite your client', why: 'They sign in, see their own runs and answer what waits for them.', done: f.invited, href: '#/people', cta: 'Open People' },
  ]
}

/** The connection names the boxes of a deployed workflow open, from what each component declares (`*` and `config.x` mean the box's setting). */
export function wantedConnections(ir: { nodes?: Record<string, { use?: string; config?: Record<string, unknown> }> } | undefined, components: { name: string; connections?: string[]; config?: any }[]): string[] {
  const found = new Set<string>()
  for (const node of Object.values(ir?.nodes ?? {})) {
    const def = components.find((c) => c.name === node.use)
    for (const declared of def?.connections ?? []) {
      const key = declared === '*' ? 'connection' : declared.startsWith('config.') ? declared.slice(7) : undefined
      const name = key ? (node.config?.[key] ?? def!.config?.properties?.[key]?.default) : declared
      if (typeof name === 'string' && name) found.add(name)
    }
  }
  return [...found]
}

/**
 * A workflow of the user's own is live. The workspace that came with sample data has one live from the start: in the browser
 * nothing in it counts, and on the desktop, where it is where you work, only what one of your client folders made.
 */
export function isLive(x: { desktop: boolean; demo: boolean; workflows: { name: string; labels: Record<string, unknown> }[]; folders: string[] }): boolean {
  return x.workflows.some((w) => !!w.labels.live && (!x.demo || (x.desktop && x.folders.includes(w.name))))
}

/** A provider Ask AI could use now. The scripted one is for tests. */
export const aiReady = (providers: { id: string; ready: boolean }[] | undefined): boolean => !!providers?.some((p) => p.ready && p.id !== 'scripted')

interface Load { data?: unknown; status?: number }

/**
 * What Home has to work with. A hosted server (`ops api`) has no builder routes (/api) and refuses them, so Home must not wait
 * for them: it leaves the builder parts out. A server error or a dead network is not that: it stays "loading" and is retried.
 */
export function homeState(l: { ai: Load; interviews: Load; clients: Load; workflows: Load; runs: Load }): 'loading' | 'ready' | 'no-builder' {
  const builder = [l.ai, l.interviews, l.clients]
  const refused = builder.some((x) => x.data === undefined && x.status !== undefined && x.status >= 400 && x.status < 500)
  if (!l.workflows.data || !l.runs.data) return 'loading'
  if (refused) return 'no-builder'
  return builder.every((x) => x.data) ? 'ready' : 'loading'
}

/** The number the list shows beside a step. Steps are not always done in order. */
export const stepNumber = (steps: Step[], step: Step): number => steps.indexOf(step) + 1

/** The first step that is not done, or undefined when everything is. */
export const nextStep = (steps: Step[]): Step | undefined => steps.find((s) => !s.done)
