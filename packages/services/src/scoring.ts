import { hasRedaction, type Database } from '@ap/ports'

/**
 * How a replay's output is compared with what a test case expects. With no rules every expected field must be
 * exactly equal. A test set (the cases of one workflow) can set a rule for a field, by its path in the expected
 * output: `nodes.read.total`, or `nodes.read.lines[*].sku` for that field in every item of a list.
 */
export type FieldRule =
  | { path: string; type: 'ignore' | 'text' | 'contains' | 'unordered' }
  | { path: string; type: 'number'; tolerance: number }
  | { path: string; type: 'judge'; judgeId: string }

export const RULE_TYPES = ['ignore', 'number', 'text', 'contains', 'unordered', 'judge'] as const

export interface Score {
  score: number
  matched: number
  total: number
  misses: string[]
  /** Why each miss is one. Only when there are rules. */
  reasons?: Record<string, string>
  /** Those of the misses where the judge was not sure. They do not pass, and only a person can say whether they should. */
  needsPerson?: string[]
}

/** What a judge said about one field whose text is not exactly the expected one. */
export interface Judged { pass: boolean; reason: string; unsure?: boolean }

/** The part of the judge service that scoring uses: a judge grades one box of one run. */
export interface BoxJudge {
  list(tenantId: string, workflow: string): Promise<{ id: string; nodeId: string }[]>
  grade(tenantId: string, judgeId: string, runId: string): Promise<{ verdict: 'pass' | 'fail' | 'unsure'; reason: string | null }>
}

interface Tally { matched: number; total: number; misses: string[]; reasons: Record<string, string> }
const tally = (): Tally => ({ matched: 0, total: 0, misses: [], reasons: {} })
const miss = (t: Tally, path: string, why: string) => { t.misses.push(path); t.reasons[path] = why }

const countLeaves = (v: unknown): number => (v !== null && typeof v === 'object' ? Object.values(v as object).reduce((n: number, x) => n + countLeaves(x), 0) : 1)
const show = (v: unknown) => { const s = v === undefined ? 'nothing' : JSON.stringify(v); return s.length > 80 ? `${s.slice(0, 77)}...` : s }
const noSpaces = (s: string) => s.toLowerCase().replace(/\s+/g, '')
const oneSpace = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()

export function valueAt(value: unknown, path: string): unknown {
  let cur: any = value
  for (const seg of path.match(/[^.[\]]+/g) ?? []) cur = cur === null || cur === undefined ? undefined : cur[seg]
  return cur
}

/** The first few fields two items differ in, each with both values. */
function differences(e: unknown, a: unknown, fields: string[]): string {
  const some = fields.slice(0, 4).map((f) => `${f ? `${f} ` : ''}(expected ${show(valueAt(e, f))}, got ${show(valueAt(a, f))})`)
  return `${some.join(', ')}${fields.length > some.length ? `, and ${fields.length - some.length} more` : ''}`
}

/** True when the rule is one that decides a single value, and the expected value is of the kind it compares. */
function decides(rule: FieldRule, expected: unknown): boolean {
  if (rule.type === 'number') return typeof expected === 'number'
  return (rule.type === 'text' || rule.type === 'contains' || rule.type === 'judge') && typeof expected === 'string'
}

/** Why `a` does not pass the rule for the expected value `e`, or undefined when it does. */
function failsRule(rule: FieldRule, e: any, a: unknown, judged?: Judged): string | undefined {
  if (rule.type === 'number') {
    if (typeof a !== 'number') return `expected a number within ${rule.tolerance} of ${e}, got ${show(a)}`
    // binary fractions: 10.3 - 10.2 is a hair over 0.1
    const slack = Number.EPSILON * 4 * Math.max(1, Math.abs(e), Math.abs(a))
    return Math.abs(a - e) <= rule.tolerance + slack ? undefined : `${a} is more than ${rule.tolerance} away from ${e}`
  }
  if (a === e) return undefined
  if (typeof a !== 'string') return `expected text, got ${show(a)}`
  if (rule.type === 'text') return noSpaces(a) === noSpaces(e) ? undefined : 'the text differs, even ignoring case and spaces'
  if (rule.type === 'contains') {
    // an empty expected text is in everything, so it only matches an empty one
    const want = oneSpace(e)
    return want && oneSpace(a).includes(want) ? undefined : `the text does not contain ${show(e)}`
  }
  if (!a.trim()) return 'the output has no text here for the judge'
  return judged?.pass ? undefined : (judged?.reason ?? 'the judge was not asked')
}

/**
 * Fraction of the values in `expected` that `actual` matches (1 = every expected field passes). `judged` holds the
 * judge's answer for each field with a judge rule, by path; `scoreRun` asks for them.
 */
export function scoreOutput(expected: unknown, actual: unknown, rules: FieldRule[] = [], judged: Record<string, Judged> = {}): Score {
  const byPath = new Map(rules.map((r) => [r.path, r]))
  const ruleAt = (path: string) => byPath.get(path) ?? byPath.get(path.replace(/\[\d+\]/g, '[*]'))
  let ignored = false
  /** Something was compared, even if it holds no value to count (an empty list). */
  let looked = false

  const walk = (e: unknown, a: unknown, path: string, t: Tally) => {
    const rule = ruleAt(path)
    if (rule?.type === 'ignore') { ignored = true; return }
    if (rule && decides(rule, e)) {
      looked = true
      t.total++
      const why = failsRule(rule, e, a, judged[path])
      if (why === undefined) t.matched++
      else miss(t, path, why)
      return
    }
    if (e !== null && typeof e === 'object') {
      if (Array.isArray(e)) {
        looked = true
        if (!Array.isArray(a)) { t.total += Math.max(1, countLeaves(e)); miss(t, path, `expected a list, got ${show(a)}`); return }
        if (a.length !== e.length) { t.total++; miss(t, `${path}.length`, `expected ${e.length} items, got ${a.length}`) }
        if (rule?.type === 'unordered') anyOrder(e, a, path, t)
        else e.forEach((x, i) => walk(x, a[i], `${path}[${i}]`, t))
        return
      }
      for (const [k, v] of Object.entries(e as Record<string, unknown>)) walk(v, (a as Record<string, unknown> | null | undefined)?.[k], path ? `${path}.${k}` : k, t)
      return
    }
    looked = true
    t.total++
    if (!hasRedaction(e) && JSON.stringify(e) === JSON.stringify(a)) t.matched++
    else miss(t, path, hasRedaction(e) ? 'redacted placeholder cannot match' : a === undefined ? 'the output has no value here' : 'not exactly the same')
  }

  /** Pairs expected items with output items so that as many as possible pass, whatever their places. */
  const anyOrder = (e: unknown[], a: unknown[], path: string, t: Tally) => {
    const compare = (i: number, y: unknown) => { const sub = tally(); walk(e[i], y, `${path}[${i}]`, sub); return sub }
    const tries = e.map((_, i) => a.map((y) => compare(i, y)))
    const taken = new Map<number, number>() // output item -> expected item
    // augmenting paths: an earlier item gives up its pair when it has another one to move to
    const place = (i: number, seen: Set<number>): boolean => {
      for (let j = 0; j < a.length; j++) {
        if (seen.has(j) || tries[i][j].misses.length) continue
        seen.add(j)
        const other = taken.get(j)
        if (other === undefined || place(other, seen)) { taken.set(j, i); return true }
      }
      return false
    }
    const left = e.map((_, i) => i).filter((i) => !place(i, new Set()))
    const add = (s: Tally) => { t.matched += s.matched; t.total += s.total }
    for (const [j, i] of taken) add(tries[i][j])
    const used = new Set(taken.keys())
    for (const i of left) {
      // part marks come from the closest item nothing else needed
      let best = -1
      for (let j = 0; j < a.length; j++) if (!used.has(j) && (best < 0 || tries[i][j].matched > tries[i][best].matched)) best = j
      const s = best < 0 ? compare(i, undefined) : tries[i][best]
      used.add(best)
      add(s)
      const at = `${path}[${i}]`
      miss(t, at, `no item in the list matches this one${best < 0 ? '' : `; the closest one differs: ${differences(e[i], a[best], s.misses.map((m) => m.slice(at.length).replace(/^\./, '')))}`}`)
    }
  }

  const t = tally()
  walk(expected, actual, '', t)
  // ignoring every field must not turn into a pass
  if (!t.total && ignored && !looked) return { score: 0, matched: 0, total: 0, misses: ['(nothing to compare)'], reasons: { '(nothing to compare)': 'the scoring rules ignore every field this case expects' } }
  return { score: t.total ? t.matched / t.total : 1, matched: t.matched, total: t.total, misses: t.misses, ...(rules.length ? { reasons: t.reasons } : {}) }
}

/** `scoreOutput` for the output of a run, after asking the judge about each judged field whose text is not the expected one. */
export async function scoreRun(o: { tenantId: string; runId: string; expected: unknown; actual: unknown; rules: FieldRule[]; judge?: BoxJudge }): Promise<Score> {
  const judged: Record<string, Judged> = {}
  for (const r of o.rules) {
    if (r.type !== 'judge') continue
    const e = valueAt(o.expected, r.path)
    const a = valueAt(o.actual, r.path)
    if (typeof e !== 'string' || typeof a !== 'string' || !a.trim() || a === e) continue
    try {
      if (!o.judge) throw new Error('no judge is set up')
      const g = await o.judge.grade(o.tenantId, r.judgeId, o.runId)
      const unsure = g.verdict === 'unsure'
      judged[r.path] = { pass: g.verdict === 'pass', unsure, reason: `${unsure ? 'needs a person, the judge is not sure' : 'the judge said no'}: ${g.reason ?? 'no reason given'}` }
    } catch (err) {
      judged[r.path] = { pass: false, reason: `the judge could not answer: ${(err as Error).message}` }
    }
  }
  const score = scoreOutput(o.expected, o.actual, o.rules, judged)
  const needsPerson = score.misses.filter((m) => judged[m]?.unsure)
  return { ...score, ...(needsPerson.length ? { needsPerson } : {}) }
}

/** The rules of one workflow's test set. */
export async function testRules(db: Database, workflow: string): Promise<FieldRule[]> {
  return ((await db.query('select rules from test_rules where workflow = $1', [workflow]))[0]?.rules ?? []) as FieldRule[]
}

/** The rules as they are stored, and every reason one of them cannot be. */
export function parseRules(raw: unknown): { rules: FieldRule[]; problems: string[] } {
  if (!Array.isArray(raw)) return { rules: [], problems: ['rules must be a list'] }
  if (raw.length > 100) return { rules: [], problems: ['a test set can have at most 100 rules'] }
  const rules: FieldRule[] = []
  const problems: string[] = []
  const seen = new Set<string>()
  raw.forEach((x: any, i) => {
    const path = typeof x?.path === 'string' ? x.path.trim() : ''
    if (!path || path.length > 300) return void problems.push(`rule ${i + 1}: choose the field it is for`)
    const bad = (why: string) => void problems.push(`${path}: ${why}`)
    if (seen.has(path)) return bad('has two rules; keep one')
    seen.add(path)
    if (!RULE_TYPES.includes(x.type)) return bad(`the rule must be one of ${RULE_TYPES.join(', ')}`)
    if (x.type === 'number') {
      if (typeof x.tolerance !== 'number' || !Number.isFinite(x.tolerance) || x.tolerance < 0) return bad('write the tolerance as a number, 0 or more')
      rules.push({ path, type: 'number', tolerance: x.tolerance })
    } else if (x.type === 'judge') {
      if (typeof x.judgeId !== 'string' || !x.judgeId) return bad('choose the judge')
      rules.push({ path, type: 'judge', judgeId: x.judgeId })
    } else rules.push({ path, type: x.type })
  })
  rules.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { rules, problems }
}
