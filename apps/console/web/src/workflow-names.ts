import { createContext, useContext, useMemo } from 'react'

/**
 * A workflow is stored under the name its file gives it, and the menu calls it by its folder, which can differ. Every
 * screen shows the folder, so one workflow has one name. What is stored, asked for and filtered by stays the stored name.
 */
export interface WorkflowFolder { name: string; workflow?: string | null }

/** The folders of this workspace; undefined until they are read, empty on a server that has none. */
export const WorkflowFolders = createContext<WorkflowFolder[] | undefined>(undefined)

/** The folder of this workflow, when exactly one folder has it. */
const folderOf = (folders: WorkflowFolder[] | undefined, workflow: string) => {
  const mine = (folders ?? []).filter((f) => f.workflow === workflow)
  return mine.length === 1 ? mine[0]!.name : undefined
}
export const workflowName = (folders: WorkflowFolder[] | undefined, workflow: string) => folderOf(folders, workflow) ?? workflow
export const workflowHref = (folders: WorkflowFolder[] | undefined, workflow: string) => {
  const folder = folderOf(folders, workflow)
  return folder ? `#/clients/${encodeURIComponent(folder)}` : `#/workflow/${encodeURIComponent(workflow)}`
}

export function useWorkflowNames() {
  const folders = useContext(WorkflowFolders)
  return useMemo(() => ({ nameOf: (workflow: string) => workflowName(folders, workflow), hrefOf: (workflow: string) => workflowHref(folders, workflow) }), [folders])
}
