import { stableHash } from '@ap/core'

/**
 * The repeat score: the same input run several times, and how often the workflow gives the same result. Pure: it takes the
 * runs as the runs service returns them (`runs.get`) and the workflow, and says how many runs ended the same way, how many
 * took the same path, and, box by box, how many gave the same answer. Values that change on every run by design (the run's
 * own id, timestamps) are left out of the comparison.
 */
export interface RepeatView {
  run: { id: string; status: string; output?: unknown; error?: string | null }
  nodes: { nodeId: string; visit: number; attempt?: number; status: string; port?: string | null; input?: unknown; output?: unknown; error?: string | null; model?: string | null; startedAt?: string | null }[]
  reviews: { nodeId: string; status: string }[]
  /** The call.* events tell what the model and outside systems answered, so a difference can be traced to them. */
  events?: { type: string; nodeId?: string | null; data?: any }[]
}
interface IrLike {
  nodes: Record<string, { label?: string }>
}

/**
 * Why a box gave different answers: `before` an earlier box gave it something else, `outside` an outside system answered
 * differently (a new order number each time), `model` the model answered differently, `code` its own code did (same input,
 * same answers from outside, different result). Only `model` and `code` make a workflow unsteady.
 */
export type RepeatCause = 'before' | 'outside' | 'model' | 'code'

export interface RepeatBox {
  id: string
  label: string
  /** Runs this box ran in. */
  ran: number
  /** Runs that gave the most common answer. */
  same: number
  /** How many different answers it gave. */
  variants: number
  usesModel: boolean
  /** Fields that differ between the most common answer and another one (at most five). */
  differs: string[]
  cause?: RepeatCause
}
export interface RepeatScore {
  runs: number
  done: number
  /** Runs that have not ended yet. The score is only given once this is empty. */
  pending: string[]
  /** Runs that ended the same way (status and where), runs whose final output was the same, and the groups. */
  end: { same: number; sameOutput: number; groups: { kind: string; at?: string | string[] | null; error?: unknown; runs: string[] }[] }
  path: { same: number }
  boxes: RepeatBox[]
  /** Every run ended the same way, took the same path, and no box gave different answers on its own (outside systems aside). */
  steady: boolean
  headline: string
}

const ENDED = new Set(['finished', 'failed', 'waiting', 'cancelled'])
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/

/** The value with what changes on every run by design taken out: the run's own id and timestamps. */
export function steadyValue(value: unknown, runId: string): unknown {
  // a run id is long and random; a short one (a test's) is not looked for, so it cannot eat ordinary words
  if (typeof value === 'string') return ISO_TIME.test(value) ? '<time>' : runId.length >= 8 ? value.split(runId).join('<run>') : value
  if (Array.isArray(value)) return value.map((v) => steadyValue(v, runId))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, steadyValue(v, runId)]))
  return value
}

/** The paths where two values differ, as `a.b[2]`, at most `limit` of them. */
export function differingFields(a: unknown, b: unknown, limit = 5, at = ''): string[] {
  if (stableHash(a) === stableHash(b)) return []
  const obj = (v: unknown) => !!v && typeof v === 'object'
  if (!obj(a) || !obj(b) || Array.isArray(a) !== Array.isArray(b)) return [at || 'the whole answer']
  const out: string[] = []
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length) && out.length < limit; i++) out.push(...differingFields(a[i], b[i], limit - out.length, `${at}[${i}]`))
    return out
  }
  const keys = [...new Set([...Object.keys(a as object), ...Object.keys(b as object)])].sort()
  for (const k of keys) {
    if (out.length >= limit) break
    out.push(...differingFields((a as any)[k], (b as any)[k], limit - out.length, at ? `${at}.${k}` : k))
  }
  return out
}

/** Groups items by a key, biggest group first (ties keep the order the items came in). */
function groups<T>(items: T[], key: (x: T) => string): T[][] {
  const by = new Map<string, T[]>()
  for (const x of items) {
    const k = key(x)
    by.set(k, [...(by.get(k) ?? []), x])
  }
  return [...by.values()].sort((a, b) => b.length - a.length)
}

/** A box that ran once per run is compared as that one visit; the field names then read as the box's own. */
const one = (answer: unknown[]) => (answer.length === 1 ? answer[0] : answer)
const field = (path: string) => (path === 'status' ? 'whether it finished' : path === 'port' ? 'the exit it took' : path.replace(/^output\.?/, '').replace(/\.output\b/, '') || 'the whole answer')

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export function repeatScore(views: RepeatView[], ir?: IrLike): RepeatScore {
  const labelOf = (id: string) => ir?.nodes?.[id]?.label ?? id
  const pending = views.filter((v) => !ENDED.has(v.run.status)).map((v) => v.run.id)
  const n = views.length
  const ended = views.filter((v) => ENDED.has(v.run.status))
  const ordered = (v: RepeatView) => [...v.nodes].sort((a, b) => String(a.startedAt ?? '').localeCompare(String(b.startedAt ?? '')) || a.visit - b.visit)

  // how a run ended: its status and where (the box that waits for a person, or the box that failed and why)
  const endOf = (v: RepeatView) => {
    if (v.run.status === 'waiting') return { kind: 'waiting', at: v.reviews.filter((r) => r.status === 'asked').map((r) => r.nodeId).sort() }
    if (v.run.status === 'failed') {
      const f = [...ordered(v)].reverse().find((x) => x.status === 'failed')
      return { kind: 'failed', at: f?.nodeId ?? null, error: steadyValue(f?.error ?? v.run.error ?? null, v.run.id) }
    }
    return { kind: v.run.status }
  }
  const endGroups = groups(ended, (v) => stableHash(endOf(v)))
  const outputGroups = groups(ended, (v) => stableHash(steadyValue(v.run.output ?? null, v.run.id)))
  // by box and visit, not by time: a for-each that takes items at once starts them in whatever order they finish
  const byVisit = (v: RepeatView) => [...v.nodes].sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.visit - b.visit)
  const pathGroups = groups(ended, (v) => stableHash(byVisit(v).map((x) => [x.nodeId, x.port ?? 'default'])))

  // box by box: every visit's status, exit and answer, compared across the runs it ran in
  const ids = [...new Set(ended.flatMap((v) => ordered(v).map((x) => x.nodeId)))]
  const boxes: RepeatBox[] = ids.map((id) => {
    const seen = ended
      .map((v) => ({ v, visits: byVisit(v).filter((x) => x.nodeId === id && x.status !== 'running') }))
      .filter((x) => x.visits.length)
      .map(({ v, visits }) => {
        const calls = (model: boolean) => (v.events ?? [])
          .filter((e) => e.nodeId === id && e.type.startsWith('call.') && (e.type === 'call.model') === model && !e.data?.error)
          .filter((e) => visits.some((x) => (e.data?.visit ?? x.visit) === x.visit && (e.data?.attempt === undefined || x.attempt === undefined || e.data.attempt === x.attempt)))
          .map((e) => steadyValue(e.data?.output ?? null, v.run.id))
        return {
          answer: visits.map((x) => ({ status: x.status, port: x.port ?? 'default', output: steadyValue(x.status === 'failed' ? { error: x.error ?? null } : x.output ?? null, v.run.id) })),
          input: stableHash(visits.map((x) => steadyValue(x.input ?? null, v.run.id))),
          outside: stableHash(calls(false)),
          model: calls(true),
          usesModel: visits.some((x) => !!x.model),
        }
      })
    const g = groups(seen, (x) => stableHash(x.answer))
    const differs = g.length > 1 ? [...new Set(g.slice(1).flatMap((o) => differingFields(one(g[0][0].answer), one(o[0].answer)).map(field)))].slice(0, 5) : []
    const varies = (k: (x: (typeof seen)[number]) => string) => new Set(seen.map(k)).size > 1
    // why it differs, nearest cause first: what it was given, what an outside system answered, what the model answered, else its own code
    const cause: RepeatCause | undefined = g.length < 2 ? undefined : varies((x) => x.input) ? 'before' : varies((x) => x.outside) ? 'outside' : varies((x) => stableHash(x.model)) ? 'model' : 'code'
    return { id, label: labelOf(id), ran: seen.length, same: g[0]?.length ?? 0, variants: g.length, usesModel: seen.some((x) => x.usesModel), differs, ...(cause ? { cause } : {}) }
  }).filter((b) => b.ran > 0)

  const endSame = endGroups[0]?.length ?? 0
  const pathSame = pathGroups[0]?.length ?? 0
  const outsideOnly = boxes.filter((b) => b.cause === 'outside')
  const unsteady = boxes.filter((b) => b.cause === 'model' || b.cause === 'code')
  const steady = !pending.length && n > 0 && endSame === n && pathSame === n && !unsteady.length
  const outsideNote = outsideOnly.length ? ` The only differences came from outside systems that answer differently each time (${outsideOnly.map((b) => b.label).join(', ')}), which is expected.` : ''
  const headline = pending.length
    ? `${ended.length} of ${n} runs have ended.`
    : steady
      ? `All ${n} runs ended the same way and took the same path${outsideOnly.length ? '.' + outsideNote : ', and every step gave the same answer each time.'}`
      : `${endSame} of ${n} runs ended the same way${pathSame < n ? `, ${pathSame} of ${n} took the same path` : ''}.${unsteady.length ? ` ${plural(unsteady.length, 'box', 'boxes')} gave different answers on ${unsteady.length === 1 ? 'its' : 'their'} own: ${unsteady.map((b) => `${b.label} (${b.cause === 'model' ? 'the model answered differently' : 'its code'})`).join(', ')}.` : ''}`
  return {
    runs: n,
    done: ended.length,
    pending,
    end: { same: endSame, sameOutput: outputGroups[0]?.length ?? 0, groups: endGroups.map((g) => ({ ...endOf(g[0]), runs: g.map((v) => v.run.id) })) as RepeatScore['end']['groups'] },
    path: { same: pathSame },
    boxes,
    steady,
    headline,
  }
}
