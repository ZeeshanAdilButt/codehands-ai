import type { SavedInterview } from './resume'

/** Where a new Ask AI conversation starts and which workflow folder it writes to. Pure, so it is tested without a browser. */

/** The folder a name becomes. The same rule as `clientSlug` in packages/builder, which the server uses. */
export const folderOf = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

/** A name for a workflow nobody named: its ready-made start, else the first words of the description. Never one that is in use. */
export function suggestName(o: { text: string; start?: string; taken: string[] }): string {
  const words = o.text.trim().split(/[.,;:!?\n]/)[0].split(/\s+/).slice(0, 6).join(' ')
  const base = [o.start, words].find((x) => x && folderOf(x)) ?? 'New workflow'
  const taken = new Set(o.taken)
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base} ${n}`
    if (!taken.has(folderOf(name))) return name
  }
}

/** Why a typed name cannot be used. Two workflows with one name would write over each other's files. */
export function nameProblem(name: string, o: { folders: string[]; conversations: string[] }): string | undefined {
  if (!name.trim()) return
  const folder = folderOf(name)
  if (!folder) return 'Use letters or digits.'
  if (o.folders.includes(folder)) return 'You have a workflow with this name. Choose it under "Add it to", or use another name.'
  if (o.conversations.includes(folder)) return 'A conversation with this name is not finished. Carry on with it in the list, or use another name.'
}

/** The newest conversation about a workflow, to go on with instead of starting over. The list is newest first. */
export const conversationOf = (list: SavedInterview[], folder: string): SavedInterview | undefined => list.find((i) => i.client === folder)

export interface RebuildCheck { reason?: string; specEdited: boolean; editedByHand: string[] }

/** Why Ask AI cannot change a workflow. Generate leaves files alone that a person changed, so asking would do nothing. */
export function cannotChange(check: RebuildCheck, conversation: boolean): string | undefined {
  if (check.editedByHand.includes('workflow.yaml')) return 'Its steps were changed by hand after Ask AI wrote them. Ask AI leaves such changes alone, so make this one on the canvas.'
  // a new conversation starts from the plan in the folder, a saved one has its own
  if (!conversation && (check.reason || check.specEdited)) return 'Ask AI has no plan to go on from for this workflow, so change it on the canvas.'
}
