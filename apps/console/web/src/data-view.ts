/** Pure helpers for what a step read and wrote, and for the Data screen, so they can be tested without a browser. */
export interface Touch {
  step: string; visit: number; system: string | null; table: string | null; op: 'read' | 'write'
  rows: number | null; id: string | null; outcome: 'done' | 'failed' | 'recorded' | 'not_sent'; practice: boolean
}
export interface TouchLine extends Touch { times: number }

/** The calls of one visit of a step as lines: the same table read three times is one line. What was written comes first. */
export function touchLines(all: Touch[], step: string, visit = 1): TouchLine[] {
  const out = new Map<string, TouchLine>()
  for (const t of all) {
    if (t.step !== step || t.visit !== visit) continue
    const key = [t.system, t.table, t.op, t.outcome, t.op === 'write' ? t.id : ''].join('\n')
    const had = out.get(key)
    if (had) out.set(key, { ...had, times: had.times + 1, rows: had.rows === null || t.rows === null ? null : had.rows + t.rows })
    else out.set(key, { ...t, times: 1 })
  }
  return [...out.values()].sort((a, b) => Number(b.op === 'write') - Number(a.op === 'write'))
}

export const dataLink = (system: string | null, table?: string | null) => `#/data?${new URLSearchParams({ ...(system === null ? {} : { system }), ...(table ? { table } : {}) })}`
export const systemName = (system: string | null) => system ?? 'your own tables'

/** The words before the table's name: "Wrote SO-1001 to", "Read 2 rows from". */
export function touchWords(t: TouchLine): string {
  if (t.op === 'write') {
    const what = t.id && !t.id.includes('[REDACTED_') ? ` ${t.id}` : ''
    if (t.outcome === 'failed') return `Could not write${what} to`
    if (t.outcome === 'not_sent') return 'Would write to'
    return t.outcome === 'recorded' ? `Wrote${what} in the earlier run, not again, to` : `Wrote${what} to`
  }
  if (t.outcome === 'failed') return 'Could not read'
  return t.rows === null ? 'Read' : t.rows === 0 ? 'Found nothing in' : `Read ${t.rows} ${t.rows === 1 ? 'row' : 'rows'} from`
}

/** A value of a row in one cell. What does not fit in a cell is counted; the screen opens it on a click. */
export function cellText(v: unknown): string {
  if (v === null || v === undefined || v === '') return '-'
  if (Array.isArray(v)) return v.every((x) => typeof x !== 'object' || x === null) ? v.join(', ') || '-' : `${v.length} ${v.length === 1 ? 'item' : 'items'}`
  if (typeof v === 'object') return Object.entries(v).filter(([, x]) => typeof x !== 'object' && x !== '').map(([k, x]) => `${k} ${x}`).join(', ') || '-'
  return typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v).replace(/\[REDACTED_[A-Z_]+\]/g, 'hidden')
}
