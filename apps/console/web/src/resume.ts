/** One saved Ask AI conversation, as `GET /api/interviews` lists them, newest first. */
export interface SavedInterview { id: string; client: string; title: string; phase: string; updatedAt: string; steps: number; known: number; topics: number; blueprint: string | null; blueprintName?: string | null }

export interface Resume { label: string; href: string; /** How far it got. */ state: string; at: string; /** The conversation, when `href` is the workflow it wrote. */ ask?: string }

const count = (n: number, one: string) => `${n} ${n === 1 ? one : one + 's'}`

/** How far a conversation got, in one line. */
export const stateOf = (i: SavedInterview) => (i.phase === 'generated' ? `Workflow written, ${count(i.steps, 'step')}` : `${i.known} of ${i.topics} topics known`)

/** Where a person goes on with a conversation: the workflow once it is written, the questions before that. */
export function resumeOf(i: SavedInterview): Resume {
  const at = { state: stateOf(i), at: i.updatedAt }
  const ask = `#/ask/${i.id}`
  return i.phase === 'generated' ? { label: 'Open the workflow', href: `#/clients/${encodeURIComponent(i.client)}`, ask, ...at } : { label: 'Continue where you stopped', href: ask, ...at }
}

/** The newest conversation that started from this blueprint. */
export function resumeBlueprint(list: SavedInterview[] | undefined, blueprint: string | null | undefined): Resume | undefined {
  const hit = blueprint ? list?.find((i) => i.blueprintName === blueprint) : undefined
  return hit && resumeOf(hit)
}
