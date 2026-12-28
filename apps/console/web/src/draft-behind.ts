/** The files of a workflow that hold changes its draft does not have. Null when a test runs what the files say. */
export interface Behind { /** An example without files of its own: a newer one came with the app. */ example?: boolean; folder: string; bundleId: string; files: string[]; /** Steps whose model was chosen on screen, which a deploy from the files undoes. */ models: string[] }

const listed = (all: string[]) => (all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all.at(-1)}` : all[0])
const name = (path: string) => (path === 'workflow.yaml' ? 'the workflow' : /^prompts\/(.+)\.md$/.exec(path)?.[1].replace(/^/, 'the prompt ') ?? path)

/** "A test runs the draft, without your changes to the workflow, the prompt triage.main and 2 more files." */
export function behindWords(files: string[]): string {
  const shown = files.slice(0, files.length > 3 ? 2 : 3).map(name)
  const rest = files.length - shown.length
  return `A test runs the draft, without your changes to ${listed(rest ? [...shown, `${rest} more files`] : shown)}.`
}

/** What deploying from the files would undo, said before the button is pressed. */
export const modelWords = (steps: string[]) => (steps.length ? ` Deploying puts the model you chose on screen for ${listed(steps)} back to the one in the files.` : '')

/** Said after a deploy: whose text a prompt has now. Nothing is lost, the older text is a version of the prompt. */
export const tookFromFiles = (r: { promptsReplaced?: { key: string; version: number }[]; promptsKept?: string[] }): string =>
  [
    ...(r.promptsReplaced ?? []).map((x) => `${x.key} now has the text of its file, in place of version ${x.version}, which stays in its history.`),
    ...(r.promptsKept?.length ? [`Kept the screen text of ${r.promptsKept.join(', ')}.`] : []),
  ].join(' ')
