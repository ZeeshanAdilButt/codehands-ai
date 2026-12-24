import { isDeepStrictEqual } from 'node:util'
import type { BundleCode, WorkflowIR } from '@ap/core'
import { componentOf } from './freeze.ts'
import { isCodeFile } from './code-rules.ts'

export type LiveChange = 'changed' | 'new'

export interface DeployedFiles {
  ir: WorkflowIR
  nodeConfig?: Record<string, Record<string, unknown>>
  /** The texts the deployment runs with, by prompt key. */
  prompts: Record<string, string>
  code?: BundleCode | null
}

const same = (a: string, b: string) => a.replace(/\r\n/g, '\n').trim() === b.replace(/\r\n/g, '\n').trim()
/** Without what is only written differently: the order of the keys, and settings that say nothing. */
const plain = (ir: WorkflowIR, tuned: Record<string, Record<string, unknown>> = {}) =>
  JSON.parse(JSON.stringify({ ...ir, nodes: Object.fromEntries(Object.entries(ir.nodes).map(([id, n]) => [id, { ...n, config: { ...n.config, ...(tuned[id] ?? {}) } }])) }))

/** The files of a folder that differ from what is deployed. Only files a deployment takes along are compared. */
export function changedSinceDeploy(ir: WorkflowIR | undefined, files: { path: string; text: string }[], d: DeployedFiles): Record<string, LiveChange> {
  const out: Record<string, LiveChange> = {}
  // "<folder>/components/...": the folder in front is the one it was deployed from
  const stored = new Map(Object.entries(d.code?.files ?? {}).map(([p, text]) => [p.slice(p.indexOf('/') + 1), text]))
  const used = new Set(Object.values(ir?.nodes ?? {}).map((n) => n.use))
  for (const { path, text } of files) {
    if (path === 'workflow.yaml') {
      if (ir && !isDeepStrictEqual(plain(ir), plain(d.ir, d.nodeConfig))) out[path] = 'changed'
      continue
    }
    const prompt = /^prompts\/(.+)\.md$/.exec(path)?.[1]
    if (prompt !== undefined) {
      const had = d.prompts[prompt]
      if (had === undefined) out[path] = 'new'
      else if (!same(had, text)) out[path] = 'changed'
      continue
    }
    const had = stored.get(path)
    if (had !== undefined) {
      if (!same(had, text)) out[path] = 'changed'
      continue
    }
    const use = componentOf(path)
    if (use && used.has(use) && isCodeFile(path) && !stored.has(`components/${use}/component.ts`)) out[path] = 'new'
  }
  return out
}
