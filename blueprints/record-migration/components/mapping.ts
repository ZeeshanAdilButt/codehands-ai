import { numberFrom } from '@ap/components'
import { groupsOf, type Issue, type MappingLine, type NewRecord, type OldRecord, type Target } from './schemas.ts'

/** What an agreed mapping does, in plain code. The trial before the agreement and the real conversion use the same lines. */

export const NUMBERS: Record<string, ',' | '.'> = { '1.234,56': ',', '1,234.56': '.' }
const EITHER = 'DD/MM/YYYY or MM/DD/YYYY'
const ORDERS: Record<string, string> = { 'DD.MM.YYYY': 'dmy', 'DD/MM/YYYY': 'dmy', 'MM/DD/YYYY': 'mdy', 'YYYY-MM-DD': 'ymd' }
export const DATES = [...Object.keys(ORDERS), EITHER]
const HOW: Record<string, Target['kind']> = { copy: 'text', number: 'number', date: 'date', codes: 'codes', link: 'link' }

/** A day that exists, as YYYY-MM-DD. */
export function day(text: string, order: string): string | undefined {
  const p = text.trim().split(/[./-]/).map(Number)
  if (p.length !== 3 || p.some((n) => !Number.isInteger(n))) return undefined
  const [y, m, d] = [p[order.indexOf('y')]!, p[order.indexOf('m')]!, p[order.indexOf('d')]!]
  const at = new Date(Date.UTC(y, m - 1, d))
  if (y < 1000 || at.getUTCMonth() !== m - 1 || at.getUTCDate() !== d) return undefined
  return at.toISOString().slice(0, 10)
}

/** `undefined`: no such day. `either`: the day and the month could be changed over, and nobody can tell from the value. */
function dateFrom(text: string, form: string): string | 'either' | undefined {
  if (form !== EITHER) return day(text, ORDERS[form]!)
  const [a, b] = [day(text, 'dmy'), day(text, 'mdy')]
  return a && b && a !== b ? 'either' : (a ?? b)
}

export function codesFrom(text: string): Record<string, string> {
  return Object.fromEntries(text.split(/[,;]/).map((p) => p.split('=').map((s) => s.trim())).filter((p) => p.length === 2 && p[0] && p[1]) as [string, string][])
}

/** Why this mapping cannot be used yet. Empty when it can. */
export function problemsOf(mapping: MappingLine[], fields: string[], targets: Target[]): string[] {
  const out: string[] = []
  for (const f of fields) {
    const n = mapping.filter((m) => m.from === f).length
    if (n !== 1) out.push(n ? `${f} is there ${n} times` : `${f} is not in the mapping`)
  }
  for (const m of mapping) {
    if (!fields.includes(m.from)) { out.push(`The export has no field ${m.from}`); continue }
    if (m.how === 'leave out') { if (!m.why.trim()) out.push(`${m.from} is left out without a reason`); continue }
    if (!HOW[m.how]) { out.push(m.how === 'open' || !m.how ? `${m.from} is still open` : `${m.from}: "${m.how}" is not a way to move a field`); continue }
    const t = targets.find((x) => x.name === m.to)
    if (!t) { out.push(m.to ? `${m.from}: the new system has no field "${m.to}"` : `${m.from}: the new field is missing`); continue }
    if (HOW[m.how] !== t.kind) out.push(`${m.from}: ${t.name} is a field for ${t.kind}, so "${m.how}" does not fit`)
    else if (m.how === 'number' && !NUMBERS[m.form]) out.push(`${m.from}: the form has to be one of ${Object.keys(NUMBERS).join(' or ')}`)
    else if (m.how === 'date' && !DATES.includes(m.form)) out.push(`${m.from}: the form has to be one of ${DATES.join(', ')}`)
    else if (m.how === 'codes') {
      const all = [...Object.values(codesFrom(m.codes)), ...Object.values(codesFrom(m.codes_before))]
      if (!Object.keys(codesFrom(m.codes)).length) out.push(`${m.from}: the codes are missing, such as "1 = ${t.values[0]}"`)
      for (const v of new Set(all)) if (!t.values.includes(v)) out.push(`${m.from}: ${t.name} can be ${t.values.join(', ')}, and not "${v}"`)
      if (m.codes_before || m.changed_on || m.changed_by) {
        if (!Object.keys(codesFrom(m.codes_before)).length || !day(m.changed_on, 'ymd')) out.push(`${m.from}: a code that changed its meaning needs codes_before and changed_on (YYYY-MM-DD)`)
        if (mapping.find((x) => x.from === m.changed_by)?.how !== 'date') out.push(`${m.from}: changed_by has to be an old field that is moved as a date`)
      }
    }
  }
  for (const t of targets) {
    const from = mapping.filter((m) => m.to === t.name && HOW[m.how])
    if (from.length > 1) out.push(`${from.map((m) => m.from).join(' and ')} both go to ${t.name}`)
    if (t.required && !from.length) out.push(`Nothing goes to ${t.name}, and the new system needs it`)
  }
  return out
}

/** Every record with what could be converted, and every value that could not, with its reason. Nothing is guessed. */
export function convert(records: OldRecord[], mapping: MappingLine[], targets: Target[]): { rows: { number: string; values: NewRecord }[]; issues: Issue[] } {
  const known = new Set(records.map((r) => r.number))
  const lines = mapping.filter((m) => HOW[m.how])
  const issues: Issue[] = []
  const rows = records.map((r) => {
    const values: NewRecord = {}
    for (const m of lines) {
      const raw = (r.fields[m.from] ?? '').trim()
      const t = targets.find((x) => x.name === m.to)!
      const odd = (problem: string) => { issues.push({ problem: `${m.from} ${problem}`, number: r.number, target: t.name, raw }) }
      if (!raw) { if (t.required) odd(`is empty, and ${t.name} is needed`); else values[t.name] = ''; continue }
      if (m.how === 'number') {
        const n = numberFrom(raw, NUMBERS[m.form]!)
        if (n === undefined) odd('is not a number'); else values[t.name] = n
      } else if (m.how === 'date') {
        const d = dateFrom(raw, m.form)
        if (d === 'either') odd('can be read as day first or as month first'); else if (!d) odd('is no date'); else values[t.name] = d
      } else if (m.how === 'codes') {
        let codes = codesFrom(m.codes)
        if (m.changed_on) {
          const by = mapping.find((x) => x.from === m.changed_by)!
          const d = dateFrom((r.fields[by.from] ?? '').trim(), by.form)
          const before = codesFrom(m.codes_before)
          // only a code that changed needs the date
          if (raw in before && (!d || d === 'either')) { odd(`is ${raw}, which depends on a date that ${by.from} does not give`); continue }
          if (d && d < m.changed_on) codes = { ...codes, ...before }
        }
        if (codes[raw]) values[t.name] = codes[raw]!; else odd(`is ${raw}, which is not in the mapping`)
      } else if (m.how === 'link' && !known.has(raw)) odd('points to a record that is not in the export')
      else values[t.name] = raw
    }
    return { number: r.number, values }
  })
  return { rows, issues }
}

/** One old code, what it turned into, and how many records that is. `value` is undefined when there is no new value. */
export interface CodeCount { field: string; code: string; value: string | undefined; count: number; example: string }

/**
 * What each old code turns into, counted. A mapping can be wrong and still fit: with "1 = closed" every record converts and
 * every comparison after it agrees. Only a person who knows the customers sees that 185 of them are not closed.
 */
export function codeCounts(records: OldRecord[], mapping: MappingLine[], valueOf: (number: string, target: string) => unknown): CodeCount[] {
  const out: CodeCount[] = []
  for (const m of mapping.filter((x) => x.how === 'codes')) {
    const counts = new Map<string, CodeCount>()
    for (const r of records) {
      const code = (r.fields[m.from] ?? '').trim() || 'empty'
      const v = valueOf(r.number, m.to)
      const value = v === undefined || v === null ? undefined : String(v) || 'empty'
      const key = `${code}|${value ?? ''}|${value === undefined}`
      const was = counts.get(key)
      if (was) was.count++
      else counts.set(key, { field: m.from, code, value, count: 1, example: r.number })
    }
    out.push(...[...counts.values()].sort((a, b) => a.code.localeCompare(b.code, 'en', { numeric: true }) || b.count - a.count))
  }
  return out
}

/** "STAT 1: 185 records became closed". `without` is said of the records that have no new value. */
export const countLine = (c: CodeCount, verb: string, without: string) =>
  `${c.field} ${c.code}: ${c.count} ${c.count === 1 ? 'record' : 'records'} ${c.value === undefined ? without : `${verb} ${c.value}`}`

/** What a mapping that can be used would do to the records: how many move as they are, and what each code would become. */
export function trial(records: OldRecord[], mapping: MappingLine[], targets: Target[]): string[] {
  const { rows, issues } = convert(records, mapping, targets)
  const odd = new Set(issues.map((i) => i.number)).size
  const values = new Map(rows.map((r) => [r.number, r.values]))
  return [
    `In a trial ${records.length - odd} of ${records.length} records move as they are${odd ? ` and ${odd} need a decision: ${groupsOf(issues).map((g) => `${g.problem} (${g.count})`).join(', ')}` : ''}`,
    ...codeCounts(records, mapping, (number, target) => values.get(number)?.[target]).map((c) => countLine(c, 'would become', c.count === 1 ? 'needs a decision' : 'need a decision')),
  ]
}

/** What a person wrote for one value, in the form the new field needs. `undefined` when it does not fit. */
export function decided(text: string, issue: Issue, t: Target, moves: (number: string) => boolean): string | number | undefined {
  const v = text.trim()
  if (v === 'empty') return t.required ? undefined : ''
  if (t.kind === 'date') return v === 'day first' ? day(issue.raw, 'dmy') : v === 'month first' ? day(issue.raw, 'mdy') : day(v, 'ymd')
  if (t.kind === 'number') return /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : undefined
  if (t.kind === 'codes') return t.values.includes(v) ? v : undefined
  if (t.kind === 'link') return moves(v) ? v : undefined
  return v || undefined
}
