/**
 * What Deploy as draft does with one `prompts/<key>.md` file when the same prompt can also be edited on screen.
 * The rule compares three texts: the file, the current text (the one a deployment would pin) and the text last taken
 * from this folder. A screen edit is never replaced by a file that did not change; when both changed, a person chooses.
 */
export interface SyncVersion {
  id: string
  version: number
  text: string
  note?: string | null
  createdBy?: string | null
  labels: string[]
}

export type PromptPlan =
  /** The file and the current text are the same. */
  | { action: 'none' }
  /** The current text stays and the file is left aside: it has not changed since it was last taken. */
  | { action: 'keep' }
  /** The file says what a person wrote on screen: note that it was taken, so the next file change is compared with it. */
  | { action: 'record' }
  /** The file becomes a new version. */
  | { action: 'import' }
  /** Both changed. */
  | { action: 'conflict'; current: SyncVersion }

/** A file checked out on Windows has other line endings: that is not a change. */
export const fileText = (text: string) => text.replace(/\r\n/g, '\n').trim()

/** The version a deployment would pin: the draft, else the newest. `versions` are newest first. */
export const currentVersion = <V extends SyncVersion>(versions: V[]): V | undefined => versions.find((v) => v.labels.includes('draft')) ?? versions[0]

/** Written by a deploy or a seed, not by a person. */
const fromFiles = (v: SyncVersion) => v.createdBy === 'builder' || v.createdBy === 'seed'

/** `note` is what a version taken from this folder carries, so the folder's own earlier takes can be told apart. */
export function planPrompt(versions: SyncVersion[], file: string, note: string): PromptPlan {
  const current = currentVersion(versions)
  if (!current) return { action: 'import' }
  const text = fileText(file)
  const same = (v: SyncVersion) => fileText(v.text) === text
  if (same(current)) return { action: fromFiles(current) ? 'none' : 'record' }
  // words a person typed stay theirs after a folder took them over, so a second folder with the same key cannot drop them
  const typed = versions.some((v) => !fromFiles(v) && fileText(v.text) === fileText(current.text))
  // another folder's text, or a blueprint's first one: nothing a person wrote, so this folder's file applies
  if (!typed && fromFiles(current) && current.note !== note) return { action: 'import' }
  const taken = versions.find((v) => v.createdBy === 'builder' && v.note === note)
  if (!taken) return versions.some(same) ? { action: 'keep' } : { action: 'conflict', current }
  if (same(taken)) return { action: 'keep' }
  return current.id === taken.id ? { action: 'import' } : { action: 'conflict', current }
}
