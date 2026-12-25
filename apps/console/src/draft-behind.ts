import { parseWorkflowYaml, type BundleCode, type WorkflowIR } from '@ap/core'
import { changedSinceDeploy, clientSlug, listFolder, readFolderFile } from '@ap/builder'
import { planPrompt, type SyncVersion } from './prompt-sync.ts'

const DEPLOYED = /^(workflow\.yaml|tables\.yaml|prompts\/.+|schemas\/.+|components\/.+)$/
export const PROMPT_FILE = /^prompts\/(.+)\.md$/

/** The files of a folder that a deployment takes along, with their text. */
export const deployedFiles = (root: string) =>
  listFolder(root).filter((f) => DEPLOYED.test(f.path)).flatMap((f) => {
    const read = readFolderFile(root, f.path)
    return read && 'content' in read ? [{ path: f.path, text: read.content }] : []
  })

/**
 * The files whose changes the next Deploy as draft would bring into this draft. A prompt or a model that was changed on
 * screen is newer in the draft than in the file, so it is not one of them: `planPrompt` decides that, as a deploy does.
 */
export async function filesAheadOf(draft: { ir: WorkflowIR; tuning: { prompts: Record<string, string> }; code?: BundleCode | null }, folder: string, root: string, versionsOf: (key: string) => Promise<SyncVersion[]>): Promise<string[]> {
  const files = deployedFiles(root)
  let ir: WorkflowIR
  try {
    ir = parseWorkflowYaml(files.find((f) => f.path === 'workflow.yaml')?.text ?? '')
  } catch {
    return [] // the page says what is wrong with the file, and nothing can be deployed from it yet
  }
  const prompts: Record<string, string> = {}
  const kept = new Set<string>()
  for (const f of files) {
    const key = PROMPT_FILE.exec(f.path)?.[1]
    if (!key) continue
    const versions = await versionsOf(key)
    const pinned = versions.find((v) => v.id === draft.tuning.prompts[key])
    if (pinned) prompts[key] = pinned.text
    if (planPrompt(versions, f.text, `from clients/${clientSlug(folder)}`).action === 'keep') kept.add(f.path)
  }
  return Object.keys(changedSinceDeploy(ir, files, { ir: draft.ir, prompts, code: draft.code })).filter((p) => !kept.has(p)).sort()
}
