/**
 * What a test run did, in plain words. Pure: it takes a run as the runs service returns it (`runs.get`) and the workflow of the
 * deployment it ran, and says whether it finished, is waiting for a person, failed (and where), or was refused (budget,
 * validation, a policy or a connection that is missing). The screen shows these sentences and never raw JSON.
 */
export type OutcomeKind = 'running' | 'finished' | 'waiting' | 'failed' | 'refused' | 'cancelled'
export type Refusal = 'budget' | 'validation' | 'policy' | 'connection' | 'deployment'

export interface PathStep {
  id: string
  label: string
  /** ok, failed, or waiting (a review box that asked a person). */
  state: 'ok' | 'failed' | 'waiting' | 'running'
  /** The exit a route or decision took, when it has several. */
  exit?: string
  ms?: number | null
}

export interface Outcome {
  runId: string
  kind: OutcomeKind
  refusal?: Refusal
  /** One short sentence for the top of the result panel. */
  headline: string
  /** What to read or do next, one or two sentences. */
  detail: string
  path: PathStep[]
  /** What the last box handed on, as "name: value" lines (never raw JSON). */
  outputs: { box: string; rows: { name: string; value: string }[] } | null
  costUsd: number
  durationMs: number | null
  failedBox?: { id: string; label: string }
  cause?: string
  waiting?: { reviewId: string; box: string; question: string }[]
  /** Why a run that finished did less than its steps promise: a list with nothing in it. */
  note?: string
}

interface ViewLike {
  run: { id: string; status: string; error?: string | null; costUsd?: number | null; createdAt?: string | null; startedAt?: string | null; finishedAt?: string | null }
  nodes: { nodeId: string; status: string; error?: string | null; port?: string | null; output?: unknown; ms?: number | null; startedAt?: string | null }[]
  reviews: { id: string; nodeId: string; status: string; question?: string | null }[]
  events: { type: string; data?: any }[]
  waitingFor?: { nodeId: string; kind: string; until?: string | null } | null
}
interface IrLike {
  nodes: Record<string, { label?: string; use?: string; over?: unknown }>
  edges?: { from: string; port: string; to: string }[]
}

const labelOf = (ir: IrLike | undefined, id: string) => ir?.nodes?.[id]?.label ?? id

const short = (v: unknown): string => {
  if (v === null || v === undefined) return 'nothing'
  if (typeof v === 'string') return v.length > 140 ? v.slice(0, 137) + '...' : v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) return v.length === 1 ? '1 item' : `${v.length} items`
  return 'details (open the run to see them)'
}

/** One level of an output as "name: value" lines. Nested objects are flattened one step, lists become a count. */
export function outputRows(output: unknown, limit = 8): { name: string; value: string }[] {
  const rows: { name: string; value: string }[] = []
  const add = (name: string, v: unknown, depth: number) => {
    if (rows.length >= limit) return
    if (v && typeof v === 'object' && !Array.isArray(v) && depth < 1) for (const [k, x] of Object.entries(v)) add(`${name}.${k}`, x, depth + 1)
    else rows.push({ name, value: short(v) })
  }
  if (output && typeof output === 'object' && !Array.isArray(output)) for (const [k, v] of Object.entries(output)) add(k, v, 0)
  else if (output !== undefined && output !== null) rows.push({ name: 'result', value: short(output) })
  return rows
}

/** Words for what went wrong, keeping the facts and dropping the machinery. */
export function plainCause(raw: string | null | undefined): string {
  const t = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (!t) return 'The run stopped without saying why. Open the run to read its record.'
  return t.length > 400 ? t.slice(0, 397) + '...' : t
}

export function refusalOf(code: string | undefined, text: string): Refusal | undefined {
  if (code === 'budget_exceeded') return 'budget'
  if (code === 'input_invalid') return 'validation'
  if (code === 'policy_blocked') return 'policy'
  if (/no connection "|secret ".*" is not set|no (database|http) driver/i.test(text)) return 'connection'
  if (/no deployment for workflow/i.test(text)) return 'deployment'
  return undefined
}

const REFUSAL_HEAD: Record<Refusal, string> = {
  budget: 'Refused: the budget ran out',
  validation: 'Refused: the input did not fit',
  policy: 'Refused: a rule of this workspace blocked it',
  connection: 'Refused: a connection is missing',
  deployment: 'Refused: there is no deployment to run',
}
const REFUSAL_NEXT: Record<Refusal, string> = {
  budget: 'Raise the run budget on the Cost screen, or pick a smaller sample.',
  validation: 'Pick another sample, or fix the input so it has the fields the first step needs.',
  policy: 'Read the rule on the Policies screen. A rule that needs a person normally sends the run to Review instead.',
  connection: 'Open Connectors, connect it (a stand-in is enough for a test), and run the test again.',
  deployment: 'Deploy the workflow as a draft first.',
}

/** A for-each is not a step the run records, so a list with nothing in it would leave no trace: the run just ends. */
function emptyLists(ir: IrLike | undefined, nodes: ViewLike['nodes']): string | undefined {
  const edges = ir?.edges ?? []
  const said = Object.entries(ir?.nodes ?? {}).flatMap(([id, n]) => {
    if (n.use !== 'flow/for-each') return []
    const reached = edges.some((e) => e.to === id && nodes.some((r) => r.nodeId === e.from && r.status === 'ok' && (r.port ?? 'default') === e.port))
    const worked = edges.some((e) => e.from === id && e.port !== 'done' && nodes.some((r) => r.nodeId === e.to))
    if (!reached || worked) return []
    const list = typeof n.over === 'string' ? n.over.split('.').at(-1)! : 'list'
    return [`"${labelOf(ir, id)}" had nothing to do, because ${list === 'attachments' ? 'the input has no attachment' : `the list "${list}" is empty`}. The steps after it did not run.`]
  })
  return said.length ? said.join(' ') : undefined
}

export function describeOutcome(view: ViewLike, ir?: IrLike): Outcome {
  const { run } = view
  const nodes = [...view.nodes].sort((a, b) => String(a.startedAt ?? '').localeCompare(String(b.startedAt ?? '')))
  const asked = view.reviews.filter((r) => r.status === 'asked')
  const path: PathStep[] = nodes.map((n) => {
    const waiting = asked.some((r) => r.nodeId === n.nodeId) || (n.status === 'running' && view.waitingFor?.nodeId === n.nodeId)
    return { id: n.nodeId, label: labelOf(ir, n.nodeId), state: n.status === 'failed' ? 'failed' : waiting ? 'waiting' : n.status === 'running' ? 'running' : 'ok', ...(n.port && n.port !== 'default' ? { exit: n.port } : {}), ms: n.ms ?? null }
  })
  const start = run.startedAt ?? run.createdAt
  const durationMs = start ? Math.max(0, new Date(run.finishedAt ?? Date.now()).getTime() - new Date(start).getTime()) : null
  const base = { runId: run.id, path, costUsd: Number(run.costUsd ?? 0), durationMs, outputs: null as Outcome['outputs'] }
  const last = [...nodes].reverse().find((n) => n.status !== 'failed' && n.output !== undefined && n.output !== null)
  const lastOut = last ? { box: labelOf(ir, last.nodeId), rows: outputRows(last.output) } : null

  if (run.status === 'queued' || run.status === 'running') {
    return { ...base, kind: 'running', headline: run.status === 'queued' ? 'Waiting for a worker to pick it up' : 'Running', detail: 'This usually takes a few seconds.' }
  }
  if (run.status === 'waiting') {
    const waiting = asked.map((r) => ({ reviewId: r.id, box: labelOf(ir, r.nodeId), question: r.question ?? 'A person has to look at this.' }))
    const who = waiting[0]
    const f = view.waitingFor
    if (!who && f && f.kind !== 'person') {
      const what = f.kind === 'message' ? 'Waiting for a reply' : f.kind === 'child' ? 'Waiting for another workflow' : 'Waiting until its time'
      return { ...base, outputs: lastOut, kind: 'waiting', waiting, headline: `${what} at "${labelOf(ir, f.nodeId)}"`, detail: f.until ? `It goes on by itself on ${new Date(f.until).toUTCString()} at the latest.` : 'It goes on by itself when that is over.' }
    }
    return {
      ...base, outputs: lastOut, kind: 'waiting', waiting,
      headline: who ? `Waiting for a person at "${who.box}"` : 'Waiting for a person',
      detail: who ? `${who.question} Answer it in Review and the run carries on. This is how the workflow is meant to behave when it is not sure.` : 'Open Review to answer.',
    }
  }
  if (run.status === 'cancelled') return { ...base, outputs: lastOut, kind: 'cancelled', headline: 'Cancelled', detail: 'The run was stopped before it finished.' }
  if (run.status === 'finished') {
    const note = emptyLists(ir, nodes)
    return { ...base, ...(note ? { note } : {}), outputs: lastOut, kind: 'finished', headline: 'Finished', detail: `It went through ${path.length} step${path.length === 1 ? '' : 's'} and finished without a person.` }
  }
  // failed
  const failedNode = [...nodes].reverse().find((n) => n.status === 'failed')
  const code = [...view.events].reverse().find((e) => e.type === 'run.failed')?.data?.code as string | undefined
  const cause = plainCause(failedNode?.error ?? run.error)
  const refusal = refusalOf(code, cause)
  if (refusal) {
    return { ...base, outputs: lastOut, kind: 'refused', refusal, headline: REFUSAL_HEAD[refusal], detail: `${cause} ${REFUSAL_NEXT[refusal]}`, cause, ...(failedNode ? { failedBox: { id: failedNode.nodeId, label: labelOf(ir, failedNode.nodeId) } } : {}) }
  }
  return {
    ...base, outputs: lastOut, kind: 'failed', cause,
    headline: failedNode ? `Failed at the step "${labelOf(ir, failedNode.nodeId)}"` : 'Failed',
    detail: `${cause} Open the run to see what the step received and why it stopped.`,
    ...(failedNode ? { failedBox: { id: failedNode.nodeId, label: labelOf(ir, failedNode.nodeId) } } : {}),
  }
}
