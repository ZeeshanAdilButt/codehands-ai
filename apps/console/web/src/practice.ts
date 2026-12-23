/** Stand-in systems that come with a blueprint so a workflow can be tried: they accept calls and nothing real happens. */
export const isPractice = (kind: string) => kind === 'pglite' || kind === 'fake'

/** The connections a run uses follow its label, not its mode: a test of the live version calls the live ones. */
export const envOfLabel = (label?: string): 'live' | 'staging' => (label === 'draft' || label === 'staging' ? 'staging' : 'live')

/** The names of the pretend systems a workflow would use in one environment ("live" or "staging"). */
export function practiceIn(connections: { name: string; env: string; kind: string }[] | undefined, ir: unknown, env: string): string[] {
  if (!connections || !ir) return []
  const text = JSON.stringify(ir)
  return [...new Set(connections.filter((c) => c.env === env && isPractice(c.kind) && text.includes(JSON.stringify(c.name))).map((c) => c.name))].sort()
}
