/** What the server says about the files of a workflow, and how the Code tab puts them in order. */
export interface WorkflowFile { path: string; size: number; changedAt: number; what: string; steps: string[] }
export interface WorkflowStep { id: string; label: string; kind: string; use: string; code: 'own' | 'platform' | 'missing'; files: string[] }
export interface OpenWith { folder: boolean; editor: boolean; claude: boolean; codex: boolean }
export interface FolderView {
  name: string
  workflow: string | null
  /** Why workflow.yaml cannot be read, when it cannot. */
  problem?: string
  folder: string
  /** Null when this person or this computer may not open programs. */
  open: OpenWith | null
  files: WorkflowFile[]
  steps: WorkflowStep[]
}

/** A step that came with the platform has no file here: its code is named like this in the address. */
export const platformFile = (use: string) => `~${use}`
export const platformUse = (file: string) => (file.startsWith('~') ? file.slice(1) : undefined)

/** A short name for a file, next to its real one. */
export function shortName(path: string): string {
  if (/^prompts\/.+\.md$/.test(path)) return 'Instructions'
  const inStep = /^components\/[^/]+\/[^/]+\/(.+)$/.exec(path)?.[1]
  if (inStep === undefined) return ''
  return ({ 'component.ts': 'Code', 'contract.ts': 'Contract', 'README.md': 'About', 'tests/cases.yaml': 'Examples', 'tests/recorded.yaml': 'Real examples' } as Record<string, string>)[inStep] ?? ''
}
/** The last part of the path, which is enough under the heading of its step. */
export const fileName = (path: string) => {
  const inStep = /^components\/[^/]+\/[^/]+\/(.+)$/.exec(path)?.[1]
  return inStep ?? path.slice(path.lastIndexOf('/') + 1)
}

const ORDER = ['Code', 'Instructions', 'Contract', 'Examples', 'Real examples', 'About']
export const byUse = (a: string, b: string) => {
  const rank = (p: string) => { const i = ORDER.indexOf(shortName(p)); return i < 0 ? ORDER.length : i }
  return rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0)
}

/** The file to show when none was chosen: the code written for this workflow, else the workflow itself. */
export function firstFile(v: Pick<FolderView, 'files' | 'steps'>): string | undefined {
  const own = v.steps.find((s) => s.code === 'own')
  return own ? `components/${own.use}/component.ts` : (v.files.find((f) => f.path === 'workflow.yaml') ?? v.files[0])?.path
}

/** The file that says most about a step: its code, else the instructions of its AI, else the code the platform has for it. */
export function fileOfStep(s: WorkflowStep): string | undefined {
  if (s.code === 'own') return `components/${s.use}/component.ts`
  return [...s.files].sort(byUse)[0] ?? (s.code === 'platform' ? platformFile(s.use) : undefined)
}

export interface FolderRow { kind: 'dir' | 'file'; name: string; path: string; depth: number; file?: WorkflowFile }

/** The folder as rows. A folder that holds only one folder shares its row, as editors show it. `closed` holds the paths of folders that are shut. */
export function folderRows(files: WorkflowFile[], closed: ReadonlySet<string>): FolderRow[] {
  interface Dir { dirs: Map<string, Dir>; files: WorkflowFile[] }
  const make = (): Dir => ({ dirs: new Map(), files: [] })
  const root = make()
  for (const f of files) {
    let at = root
    const parts = f.path.split('/')
    for (const p of parts.slice(0, -1)) {
      if (!at.dirs.has(p)) at.dirs.set(p, make())
      at = at.dirs.get(p)!
    }
    at.files.push(f)
  }
  const rows: FolderRow[] = []
  const walk = (d: Dir, prefix: string, depth: number) => {
    for (let [name, sub] of [...d.dirs].sort(([a], [b]) => (a < b ? -1 : 1))) {
      while (!sub.files.length && sub.dirs.size === 1) {
        const [[n, only]] = sub.dirs
        name += `/${n}`
        sub = only
      }
      const path = prefix + name
      rows.push({ kind: 'dir', name, path, depth })
      if (!closed.has(path)) walk(sub, `${path}/`, depth + 1)
    }
    for (const f of d.files) rows.push({ kind: 'file', name: f.path.slice(f.path.lastIndexOf('/') + 1), path: f.path, depth, file: f })
  }
  walk(root, '', 0)
  return rows
}

export const sizeText = (n: number) => (n < 1000 ? `${n} bytes` : n < 1_000_000 ? `${Math.round(n / 1000)} KB` : `${(n / 1_000_000).toFixed(1)} MB`)
