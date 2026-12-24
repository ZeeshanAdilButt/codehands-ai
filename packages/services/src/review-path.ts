import { kindOfUse, makerOf } from '@ap/core'
import type { Database } from '@ap/ports'

/** One step of the way to a review: what ran before it, the review itself, and where each answer leads. */
export interface PathStep {
  id: string
  label: string
  /** What the step does its work with: a model, a person, code, and so on. */
  kind: string
  state: 'done' | 'problem' | 'now' | 'next'
  /** The way out the step took, or for a next step the answer that leads there. Not given for the ordinary way. */
  port?: string
  /** How often it ran, when more than once (a step inside a for-each, or a loop back). */
  times?: number
  /** How many of those failed. */
  failed?: number
}

type Nodes = Record<string, { label?: string; use: string }>
const named = (port: unknown) => (typeof port === 'string' && port !== 'default' ? { port } : {})

/**
 * Where a review stands in its workflow, for the people who answer it. They may not be allowed to open the workflow or the run,
 * so this holds names and states only, never what went into a step or came out of it.
 *
 * `until` leaves out what ran after an answered review; while it waits, everything that ran came before it.
 *
 * The review's own box is `now` because the review says so: not every run has a row for it. A workflow branches, so there is
 * no "step 4 of 6": what is known is what ran and what comes after each answer.
 *
 * `madeBy` names, for each field of the reviewed data, the step with a prompt that gave it its value. A correction of the
 * field is feedback for that step (the learning loop places corrections by the same rule).
 */
export async function reviewPath(db: Database, r: { runId: string; nodeId: string; until: unknown; data: unknown }): Promise<{ path: PathStep[]; madeBy: Record<string, string> }> {
  const ir = (await db.query('select b.ir from runs r join bundles b on b.id = r.bundle_id where r.id = $1', [r.runId]))[0]?.ir as { nodes?: Nodes; edges?: { from: string; to: string; port?: string }[] } | undefined
  const nodes = ir?.nodes ?? {}
  const rows = await db.query(
    `select node_id, status, port, output, coalesce(jsonb_array_length(case when jsonb_typeof(prompt_versions) = 'array' then prompt_versions end), 0) > 0 as prompted
     from node_runs where run_id = $1 and ($2::timestamptz is null or started_at is null or started_at <= $2::timestamptz) order by started_at nulls last, visit`,
    [r.runId, r.until ?? null],
  )
  const step = (id: string) => ({ id, label: nodes[id]?.label ?? id, kind: nodes[id] ? kindOfUse(nodes[id].use) : 'code' })

  const ran = new Map<string, { status: string; port: unknown; times: number; failed: number }>()
  for (const n of rows) {
    if (n.node_id === r.nodeId) continue
    const before = ran.get(n.node_id)
    ran.set(n.node_id, { status: n.status, port: n.port, times: (before?.times ?? 0) + 1, failed: (before?.failed ?? 0) + (n.status === 'failed' ? 1 : 0) })
  }
  const path: PathStep[] = [...ran].map(([id, n]) => ({ ...step(id), state: n.status === 'failed' ? 'problem' : 'done', ...named(n.port), ...(n.times > 1 ? { times: n.times } : {}), ...(n.failed ? { failed: n.failed } : {}) }))
  path.push({ ...step(r.nodeId), state: 'now' })
  for (const e of ir?.edges ?? []) if (e.from === r.nodeId) path.push({ ...step(e.to), state: 'next', ...named(e.port) })

  const madeBy: Record<string, string> = {}
  const prompted = rows.filter((n) => n.prompted && n.status === 'ok' && n.node_id !== r.nodeId).reverse() as { node_id: string; output: unknown }[]
  if (r.data && typeof r.data === 'object' && !Array.isArray(r.data)) {
    for (const field of Object.keys(r.data)) {
      const maker = makerOf(prompted, field)
      if (maker) madeBy[field] = maker.node_id
    }
  }
  return { path, madeBy }
}
