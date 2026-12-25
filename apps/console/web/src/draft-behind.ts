/** The files of a workflow that hold changes its draft does not have. Null when a test runs what the files say. */
export interface Behind { folder: string; bundleId: string; files: string[] }

const name = (path: string) => (path === 'workflow.yaml' ? 'the workflow' : /^prompts\/(.+)\.md$/.exec(path)?.[1].replace(/^/, 'the prompt ') ?? path)

/** "A test runs the draft, without your changes to the workflow, the prompt triage.main and 2 more files." */
export function behindWords(files: string[]): string {
  const shown = files.slice(0, files.length > 3 ? 2 : 3).map(name)
  const rest = files.length - shown.length
  const all = rest ? [...shown, `${rest} more files`] : shown
  return `A test runs the draft, without your changes to ${all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all.at(-1)}` : all[0]}.`
}
