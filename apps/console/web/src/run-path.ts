/** The way a run took through its workflow, for the pipeline on top of the run page. `PipelineStrip.tsx` draws it. */
import { isEmpty, isObj, labelOf } from './readable-value'
import { findSpan, isWait, nameOf, walk, type Span } from './waterfall'

/** One step of a pipeline. `GET /v1/reviews/:id` gives the same (`packages/services/src/review-path.ts`). */
export interface PathStep {
  id: string; label: string; kind: string
  state: 'done' | 'problem' | 'now' | 'next'
  port?: string; times?: number; failed?: number
  /** Said under the name in place of the usual words. */
  note?: string
}
/** The name of what runs after this answer, when the workflow goes on with it. */
export const afterAnswer = (steps: PathStep[] | undefined, answer: string | undefined): string | undefined => {
  const next = (steps ?? []).filter((s) => s.state === 'next' && (!s.port || s.port === answer))
  return next.length ? next.map((s) => (s.label === s.id ? labelOf(s.id) : s.label)).join(' and ') : undefined
}

/** `span` is the row of the trace that a click opens. */
export interface RunStep extends PathStep { span?: Span }
interface Flow { nodes: { id: string; kind: string }[]; edges: { from: string; to: string; port: string }[] }

const open = (s: Span) => s.state === 'running' || s.state === 'waiting'

/**
 * The steps that ran, the one where the run stands, and what comes right after it.
 *
 * A step inside a for-each stands once with its count, as in Review, so that one run looks the same on both screens. The
 * for-each itself is named only when nothing inside it ran.
 *
 * `asks` is the step of an open question: a run can wait at a step it has no row for. `complete` is false when the trace was
 * cut: how often a step ran is then not known. `later` are the steps of the workflow that did not run and do not come next.
 */
export function runPath(root: Span, flow: Flow | undefined, label: (node: string) => string, o: { asks?: string; complete?: boolean } = {}): { steps: RunStep[]; later: string[] } {
  const seen = new Set<string>()
  const ran = new Map<string, { spans: Span[]; loop?: Span }>()
  walk(root, (s, parents) => {
    if (!s.node || (s.kind !== 'box' && s.kind !== 'loop')) return
    seen.add(s.node)
    if (s.kind === 'loop' && findSpan(s, (x) => x.kind === 'box')) return
    const at = ran.get(s.node) ?? { spans: [], loop: parents.find((p) => p.kind === 'loop') }
    at.spans.push(s)
    ran.set(s.node, at)
  })
  const kinds = new Map(flow?.nodes.map((n) => [n.id, n.kind]))
  const step = (id: string) => ({ id, label: label(id), kind: kinds.get(id) ?? 'code' })

  const standing = new Set<string>()
  const steps: RunStep[] = [...ran].map(([id, { spans, loop }]) => {
    const last = spans.at(-1)!
    const now = spans.find(open)
    const failed = spans.filter((s) => s.state === 'failed').length
    const times = spans.length > 1 && o.complete !== false ? spans.length : undefined
    const shown = spans.length > 1 && loop ? loop : now ?? spans.find((s) => s.state === 'failed') ?? last
    if (now || last.state === 'failed' || last.state === 'cancelled') standing.add(id)
    if (now) {
      const wait = findSpan(now, (s) => isWait(s) && s.end === null)?.span
      return { ...step(id), state: 'now', note: wait ? nameOf(wait, label) : now.state === 'waiting' ? 'Waiting' : 'Running now', span: shown }
    }
    return {
      ...step(id), state: failed ? 'problem' : 'done', span: shown,
      ...(last.state === 'cancelled' ? { note: 'Stopped here' } : {}),
      ...(last.exit && last.exit !== 'default' && spans.length === 1 ? { port: last.exit } : {}),
      ...(times ? { times } : {}), ...(failed && times ? { failed } : {}),
    }
  })
  if (o.asks && !ran.has(o.asks)) {
    steps.push({ ...step(o.asks), state: 'now', note: 'Waiting for a person' })
    seen.add(o.asks)
    standing.clear()
    standing.add(o.asks)
  }
  if (root.state === 'ok') return { steps, later: [] }

  const over = root.end !== null
  // a run that went on after a failure stands where it is now, not where it failed
  const now = steps.filter((s) => s.state === 'now').map((s) => s.id)
  const from = now.length ? now : over && standing.size ? [...standing].slice(-1) : steps.slice(-1).map((s) => s.id)
  const next = new Set<string>()
  for (const e of flow?.edges ?? []) {
    if (!from.includes(e.from) || seen.has(e.to)) continue
    next.add(e.to)
    steps.push({ ...step(e.to), state: 'next', ...(over ? { note: 'Did not run' } : e.port !== 'default' ? { port: e.port } : {}) })
  }
  return { steps, later: (flow?.nodes ?? []).filter((n) => !seen.has(n.id) && !next.has(n.id)).map((n) => n.id) }
}

/**
 * The step of the pipeline that a chosen row of the trace belongs to. `parents` run from the outside to the inside.
 * The steps inside a for-each open the same row, the for-each: `clicked` says which of them it was.
 */
export const stepOf = (steps: RunStep[], span: Span | undefined, parents: Span[], clicked?: string | null): string | undefined => {
  if (!span) return undefined
  if (clicked && steps.some((s) => s.id === clicked && s.span === span)) return clicked
  const own = [span, ...[...parents].reverse()]
  const node = own.find((s) => s.kind === 'box' || s.kind === 'loop')?.node
  return steps.find((s) => s.id === node)?.id ?? steps.find((s) => s.span && own.includes(s.span))?.id
}

/** One thing a run gave, with the step it came from. */
export interface Gave { node: string; value: unknown; item?: number }

/**
 * What to show as the result of a run. "Sent: yes" at the end says little about the email, so what a model read or wrote on
 * the way stands before what the last step gave. The other steps are in the pipeline. `nodes` is the recorded result of
 * every step; a for-each keeps those of its items inside its own.
 */
export function gaveOf(root: Span, nodes: Record<string, unknown>): Gave[] {
  const top = root.children.filter((s) => s.node && (s.kind === 'box' || s.kind === 'loop') && s.state === 'ok' && !isEmpty(nodes[s.node]))
  const out = new Map<string, Gave>()
  const add = (g: Gave) => { const k = `${g.item ?? ''}:${g.node}`; out.delete(k); out.set(k, g) }
  for (const s of top) {
    if (s.kind === 'box') { if (s.model || s === top.at(-1)) add({ node: s.node!, value: nodes[s.node!] }); continue }
    const whole = nodes[s.node!]
    const items = isObj(whole) && Array.isArray(whole.items) ? whole.items : []
    const many = (s.count ?? s.children.length) > 1
    let found = false
    for (const [i, item] of s.children.entries()) {
      const at = item.item ?? i
      const row = items.find((x) => isObj(x) && x.index === at) ?? items[at]
      const inner = isObj(row) && isObj(row.nodes) ? row.nodes : {}
      const boxes = item.children.filter((b) => b.kind === 'box' && b.node && b.state === 'ok' && !isEmpty(inner[b.node]))
      for (const b of boxes) if (b.model || (s === top.at(-1) && b === boxes.at(-1))) { found = true; add({ node: b.node!, value: inner[b.node!], ...(many ? { item: at } : {}) }) }
    }
    if (!found && s === top.at(-1)) add({ node: s.node!, value: whole })
  }
  return [...out.values()]
}
