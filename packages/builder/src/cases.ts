import { isMap, isSeq, parseDocument } from 'yaml'
import { edgePort, missingStartEdge, triggerId, type ProcessSpec, type TestCaseSpec } from './spec.ts'

/**
 * Turns what the interview wrote for a workflow test into a case the engine can check, with no model involved.
 *
 * The interview writes `expect: { status, path, text }`: the boxes the run should go through, in order. Here the path
 * is checked against the real arrows, the trigger is added when left out, the answers to person reviews are read off
 * the arrows the path takes (review.approved -> x means the reviewer approves), and the status follows from where the
 * path ends (on a review: waiting). A for-each is checked against the arrows but left out of the stored path: the run does
 * not record it as a box. A path the workflow does not have is kept as plain words, with a note.
 * The result has the shape of a blueprint case, so the same runner checks both.
 */

export interface CheckableCase {
  name: string
  description?: string
  input: unknown
  answers?: { decision: string }[]
  expect: unknown
}

export interface CaseReport {
  cases: CheckableCase[]
  /** Problems with the expectations, in plain words, for the README's open points. */
  notes: string[]
}

type Status = 'finished' | 'waiting' | 'failed'
const STATUSES: Status[] = ['finished', 'waiting', 'failed']

function arrows(spec: ProcessSpec) {
  const out = new Map<string, { port: string; to: string }[]>()
  for (const e of [...missingStartEdge(spec), ...spec.edges]) out.set(e.from, [...(out.get(e.from) ?? []), { port: edgePort(e), to: e.to }])
  return out
}

const labelOf = (spec: ProcessSpec, id: string) => spec.steps.find((s) => s.id === id)?.label ?? (id === triggerId(spec) ? 'the trigger' : id)

export function checkableCase(spec: ProcessSpec, t: TestCaseSpec): { case: CheckableCase; note?: string } {
  const base = { name: t.name, ...(t.description ? { description: t.description } : {}), input: t.input ?? {} }
  const e = t.expect
  if (!e || typeof e !== 'object' || Array.isArray(e)) return { case: { ...base, expect: e ?? 'describe the expected result' } }
  const x = e as { status?: unknown; path?: unknown; text?: unknown; outputs?: unknown }
  const text = typeof x.text === 'string' ? x.text : undefined
  const plain = text ?? 'describe the expected result'
  if (!Array.isArray(x.path) || !x.path.length || !x.path.every((p) => typeof p === 'string')) {
    const status = STATUSES.includes(x.status as Status) ? (x.status as Status) : undefined
    return status ? { case: { ...base, expect: { status, ...(text ? { text } : {}) } } } : { case: { ...base, expect: plain } }
  }
  const start = triggerId(spec)
  // a step may name the exit taken, "clerk_review.approved": the box id goes in the path, the exit picks the arrow
  const steps = (x.path as string[]).map(splitStep)
  if (steps[0].id !== start) steps.unshift({ id: start })
  const path = steps.map((p) => p.id)
  const out = arrows(spec)
  const known = new Set([start, ...spec.steps.map((s) => s.id)])
  const unknown = path.find((p) => !known.has(p))
  if (unknown) return { case: { ...base, expect: plain }, note: `The test "${t.name}" names a box the workflow does not have ("${unknown}"), so it is kept as plain words.` }
  const badExit = steps.find((p) => p.port && !exitsOf(spec, p.id, out).includes(p.port))
  if (badExit) return { case: { ...base, expect: plain }, note: `The test "${t.name}" leaves "${labelOf(spec, badExit.id)}" through "${badExit.port}", which that box does not have, so it is kept as plain words.` }
  const answers: { decision: string }[] = []
  for (let i = 0; i + 1 < steps.length; i++) {
    const hop = (out.get(path[i]) ?? []).filter((a) => a.to === path[i + 1] && (!steps[i].port || a.port === steps[i].port))
    if (!hop.length) return { case: { ...base, expect: plain }, note: `The test "${t.name}" goes from "${labelOf(spec, path[i])}" to "${labelOf(spec, path[i + 1])}", but there is no arrow between them, so it is kept as plain words.` }
    if (isReview(spec, path[i])) answers.push({ decision: hop[0].port })
  }
  const lastStep = steps[steps.length - 1]
  const last = lastStep.id
  // ending on a review with no exit named: the run waits there. With an exit named: the person answered and the run ends
  if (isReview(spec, last) && lastStep.port) answers.push({ decision: lastStep.port })
  const derived: Status = isReview(spec, last) && !lastStep.port ? 'waiting' : 'finished'
  const said = STATUSES.includes(x.status as Status) ? (x.status as Status) : undefined
  // a run can fail anywhere, so "failed" is taken as written; otherwise the path decides
  const status: Status = said === 'failed' ? 'failed' : derived
  const where = lastStep.port ? `${labelOf(spec, last)}" (${lastStep.port}` : labelOf(spec, last)
  const note = said && said !== status ? `The test "${t.name}" said "${said}", but its path ends at "${where}", so it expects "${status}".` : undefined
  const outputs = x.outputs && typeof x.outputs === 'object' && !Array.isArray(x.outputs) ? { outputs: x.outputs } : {}
  // a for-each hands items to its body and is not a box the run records, so the path checked against the run leaves it out
  const ran = path.filter((id) => spec.steps.find((s) => s.id === id)?.kind !== 'for-each')
  return { case: { ...base, ...(answers.length ? { answers } : {}), expect: { status, path: ran, ...outputs, ...(text ? { text } : {}) } }, ...(note ? { note } : {}) }
}

function splitStep(p: string): { id: string; port?: string } {
  const dot = p.indexOf('.')
  return dot < 0 ? { id: p } : { id: p.slice(0, dot), port: p.slice(dot + 1) }
}

const isReview = (spec: ProcessSpec, id: string) => spec.steps.find((s) => s.id === id)?.kind === 'review'

/** The exits a box has: those it declares, a review's approved and rejected, and any its arrows leave through. */
function exitsOf(spec: ProcessSpec, id: string, out: ReturnType<typeof arrows>): string[] {
  const step = spec.steps.find((s) => s.id === id)
  const declared = step?.exits ?? (step?.kind === 'review' ? REVIEW_EXITS : [])
  return [...new Set([...declared, ...(out.get(id) ?? []).map((a) => a.port)])]
}

const REVIEW_EXITS = ['approved', 'rejected']

/** Every route from the trigger to a box with no way out, without going through a box twice. Capped, for big graphs. */
export function endings(spec: ProcessSpec, cap = 500): string[][] {
  const out = arrows(spec)
  const routes: string[][] = []
  const walk = (path: string[]) => {
    if (routes.length >= cap) return
    const at = path[path.length - 1]
    const next = (out.get(at) ?? []).filter((a) => !path.includes(a.to))
    if (!(out.get(at) ?? []).length) routes.push(path)
    else if (isReview(spec, at)) {
      // a review the person can answer with an exit that has no arrow: the run ends there
      const wired = new Set((out.get(at) ?? []).map((a) => a.port))
      for (const port of exitsOf(spec, at, out).filter((x) => !wired.has(x))) routes.push([...path.slice(0, -1), `${at}.${port}`])
    }
    for (const a of next) walk([...path, a.to])
  }
  walk([triggerId(spec)])
  return routes
}

/** The workflow level cases, made checkable where the interview gave a path, and the notes about them. */
export function checkableCases(spec: ProcessSpec): CaseReport {
  const cases: CheckableCase[] = []
  const notes: string[] = []
  for (const t of spec.tests.filter((x) => !x.step)) {
    const r = checkableCase(spec, t)
    cases.push(r.case)
    if (r.note) notes.push(r.note)
  }
  return { cases, notes }
}

// ---- The cases of an example ---------------------------------------------------------------------------------------

/** What a copied case says once its expectation no longer belongs to this workflow. */
export const NOT_CHECKED = 'The example expected something else than this workflow does. Run it, look at the result, and write down what you expect.'

/**
 * Whether what a case of an example expects can still happen in this workflow. Its path is the order in which the run
 * recorded the boxes, so it is not walked arrow by arrow: two branches can be mixed. Every box must exist and be reached
 * from an earlier one, and in a finished run a box with one plain way on must be followed. A for-each is looked through,
 * because the run does not record it.
 */
export function exampleFits(spec: ProcessSpec, expect: unknown): boolean {
  if (!expect || typeof expect !== 'object' || Array.isArray(expect)) return true
  const e = expect as { status?: unknown; path?: unknown; outputs?: unknown }
  const start = triggerId(spec)
  const known = new Set([start, ...spec.steps.map((s) => s.id)])
  const checked = e.outputs && typeof e.outputs === 'object' ? Object.keys(e.outputs).map((k) => k.split('.')[0]) : []
  if (checked.some((id) => !known.has(id))) return false
  if (!Array.isArray(e.path) || !e.path.length) return true
  const path = e.path.map(String)
  if (path[0] !== start || path.some((id) => !known.has(id))) return false
  const out = arrows(spec)
  const isLoop = (id: string) => spec.steps.find((s) => s.id === id)?.kind === 'for-each'
  const after = (id: string, seen = new Set<string>()): string[] =>
    (out.get(id) ?? []).flatMap((a) => {
      if (!isLoop(a.to)) return [a.to]
      if (seen.has(a.to)) return []
      return after(a.to, new Set([...seen, a.to]))
    })
  const reached = new Set([start])
  for (const id of path) {
    if (!reached.has(id)) return false
    for (const to of after(id)) reached.add(to)
  }
  if (e.status !== 'finished') return true
  return path.every((id) => {
    const ways = out.get(id) ?? []
    // a list can be empty, and a box with named exits can end the run at one that leads nowhere
    if (!ways.length || ways.some((a) => a.port !== 'default' || isLoop(a.to))) return true
    return ways.some((a) => path.includes(a.to))
  })
}

/**
 * The test cases of the example a workflow started from, made to fit what the interview turned it into. The input of a
 * case is always kept, so it is still something to run. Text that fits comes back unchanged.
 */
export function fitExampleCases(spec: ProcessSpec, casesYaml: string): { content: string; loose: string[] } {
  const doc = parseDocument(casesYaml)
  const cases = doc.get('cases')
  if (doc.errors.length || !isSeq(cases)) return { content: casesYaml, loose: [] }
  const loose: string[] = []
  for (const item of cases.items) {
    if (!isMap(item)) continue
    const c = item.toJS(doc) as { name?: unknown; expect?: unknown }
    if (exampleFits(spec, c.expect)) continue
    item.set('expect', NOT_CHECKED)
    item.delete('answers')
    loose.push(String(c.name))
  }
  return loose.length ? { content: doc.toString({ lineWidth: 0 }), loose } : { content: casesYaml, loose }
}

/** Boxes where a run can end, and which of them a checkable case reaches. For the README. */
export function caseCoverage(spec: ProcessSpec, cases: CheckableCase[]): { ends: string[]; reached: string[]; missing: string[] } {
  const ends = [...new Set(endings(spec).map((r) => r[r.length - 1]))].filter((id) => id !== triggerId(spec))
  const reached = new Set<string>()
  for (const c of cases) {
    const e = c.expect as { path?: string[]; status?: string }
    if (!Array.isArray(e?.path)) continue
    const last = e.path[e.path.length - 1]
    // a finished run that ends on a review ended through the answer given there
    const answered = isReview(spec, last) && e.status === 'finished' ? c.answers?.[c.answers.length - 1]?.decision : undefined
    reached.add(answered ? `${last}.${answered}` : last)
  }
  return { ends, reached: ends.filter((e) => reached.has(e)), missing: ends.filter((e) => !reached.has(e)) }
}
