/**
 * The first-run checklist on Home. It follows real state, not clicks: each step is done when the thing it asks for exists.
 * Pure, so the rules can be tested.
 */
export interface HomeFacts {
  /** At least one AI provider other than the scripted test one is ready. */
  aiReady: boolean
  /** Desktop: a project is open. Browser: a client workspace exists. */
  hasProject: boolean
  desktop: boolean
  interviews: number
  /** Interviews whose files were generated, or client folders that exist. */
  generated: number
  /** A client folder with an accepted build, or client folders where no box needs code. */
  builtBox: boolean
  /** A client folder's workflow is deployed and has at least one run. */
  ranSample: boolean
  /** The workflow the "run a test" step goes to: the first client folder's, else the first deployed one. Its page has the Run a test card. */
  runTarget?: string
}

export interface Step { id: string; title: string; why: string; done: boolean; href: string; cta: string }

export function checklist(f: HomeFacts): Step[] {
  return [
    { id: 'ai', title: 'Connect an AI provider', why: 'Ask AI needs one to talk to. You also see which login is billed: your API key or your Claude or Codex subscription.', done: f.aiReady, href: '#/settings', cta: 'Open AI settings' },
    { id: 'project', title: f.desktop ? 'Create or open a project' : 'Pick a client workspace', why: f.desktop ? 'A project is a folder with its own git history. Everything you build is saved in it.' : 'One workspace per client keeps their data, runs and costs apart.', done: f.hasProject, href: f.desktop ? '#/projects' : '#/', cta: f.desktop ? 'Open projects' : 'Choose a workspace' },
    { id: 'interview', title: 'Start an interview', why: 'Describe the process in your own words. Ask AI asks only what you alone can answer.', done: f.interviews > 0, href: '#/ask', cta: 'Start an interview' },
    { id: 'generate', title: 'Generate the files', why: 'When enough is known, Ask AI writes the workflow, the data shapes, the prompts and the tests into a client folder.', done: f.generated > 0, href: '#/ask', cta: 'Go to your interviews' },
    { id: 'build', title: 'Build a box', why: 'A box the library does not have is written by AI in a sandboxed copy. You read the diff before anything is accepted.', done: f.builtBox, href: '#/workflows', cta: 'Open a client folder' },
    { id: 'run', title: 'Run a test of a workflow', why: 'Press Run a test on a workflow. It deploys a draft if needed and runs one sample. A real model may incur charges.', done: f.ranSample, href: f.runTarget ? `#/workflow/${encodeURIComponent(f.runTarget)}?test=1` : '#/workflows', cta: f.runTarget ? 'Run a test' : 'Open workflows' },
  ]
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
