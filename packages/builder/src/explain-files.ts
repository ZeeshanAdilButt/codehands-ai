import type { ComponentRegistry, WorkflowIR } from '@ap/core'
import { componentOf } from './freeze.ts'

/**
 * What each file of a workflow is for, in plain words, and which step it belongs to. It only looks at the paths, the
 * workflow and the registry, so it works for a folder on this computer and for the files a deployment stores.
 */
export interface ExplainedFile {
  path: string
  /** One sentence, or empty for a file the platform does not know. */
  what: string
  /** Ids of the steps that use it. Empty when it belongs to the whole workflow. */
  steps: string[]
}

export interface StepCode {
  id: string
  label: string
  kind: string
  use: string
  /** Where its code is: in this folder, in the platform itself, or not written yet. */
  code: 'own' | 'platform' | 'missing'
  files: string[]
}

const EXACT: Record<string, string> = {
  'workflow.yaml': 'The workflow itself: its steps, their order and what each one receives.',
  'README.md': 'What this workflow does, in words.',
  'connections.yaml': 'The outside systems it needs, by name. No password is in here.',
  'tables.yaml': 'The data tables this workflow keeps for itself.',
  'knowledge.yaml': 'The collections of documents it answers from, and how they are cut and searched. No document is in here.',
  'assistants.yaml': 'The chat assistants it sets up, with their settings.',
  'blueprint.json': 'The blueprint it started from.',
  'spec.json': 'What you told Ask AI. The other files were made from it.',
  'tests/cases.yaml': 'Examples the whole workflow is tested with.',
  'schemas/index.ts': 'The list of the shared data shapes.',
  'CLAUDE.md': 'Notes for a coding assistant that works in this folder.',
  'AGENTS.md': 'Notes for a coding assistant that works in this folder.',
}
const IN_STEP: Record<string, string> = {
  'component.ts': 'What this step does, as code.',
  'contract.ts': 'What this step takes in and gives back. Its code has to keep to it.',
  'README.md': 'What this step is for, in words.',
  'tests/cases.yaml': 'Examples this step is checked with.',
  'tests/recorded.yaml': 'Results of real runs, kept as examples for this step.',
}

const PROMPT = /^prompts\/(.+)\.md$/

/** The prompts a box uses: the one its settings name, else the ones its component always uses. */
export function promptKeysOf(node: WorkflowIR['nodes'][string], registry: ComponentRegistry): string[] {
  const def = registry.get(node.use)
  const parsed = def?.config.safeParse(node.config ?? {})
  const prompt = ((parsed?.success ? parsed.data : node.config) as Record<string, unknown> | undefined)?.prompt
  return typeof prompt === 'string' ? [prompt] : (def?.prompts ?? [])
}

export function explainFile(path: string): string {
  if (EXACT[path]) return EXACT[path]
  const use = componentOf(path)
  if (use) return IN_STEP[path.slice(`components/${use}/`.length)] ?? 'A part of this step.'
  if (PROMPT.test(path)) return 'The instructions the AI gets in this step.'
  if (path.startsWith('schemas/')) return 'The fields of a piece of data that steps pass on.'
  if (path.startsWith('fixtures/')) return 'An example the tests use.'
  return ''
}

export function explainFiles(ir: WorkflowIR | undefined, registry: ComponentRegistry, paths: string[]): { files: ExplainedFile[]; steps: StepCode[] } {
  const nodes = Object.entries(ir?.nodes ?? {})
  const keys = new Map(nodes.map(([id, n]) => [id, promptKeysOf(n, registry)]))
  const files = paths.map((path) => {
    const use = componentOf(path)
    const prompt = PROMPT.exec(path)?.[1]
    const steps = nodes.filter(([id, n]) => (use ? n.use === use : prompt !== undefined && keys.get(id)!.includes(prompt))).map(([id]) => id)
    return { path, what: explainFile(path), steps }
  })
  const has = new Set(paths)
  const steps = nodes.map(([id, n]): StepCode => {
    const def = registry.get(n.use)
    return {
      id, label: n.label ?? id, kind: def?.kind ?? 'code', use: n.use,
      code: has.has(`components/${n.use}/component.ts`) ? 'own' : def ? 'platform' : 'missing',
      files: files.filter((f) => f.steps.includes(id)).map((f) => f.path),
    }
  })
  return { files, steps }
}
