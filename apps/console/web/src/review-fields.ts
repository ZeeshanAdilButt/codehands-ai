/**
 * What the Review screen shows of a result: its fields as things a person can read and change, and where each value stands in
 * what came in. Plain functions; `screens/ReviewDetail.tsx` draws them.
 */
import { asFile, inOrder, isObj, type Obj } from './readable-value'

export type Path = (string | number)[]
export const keyOf = (path: Path) => JSON.stringify(path)

export interface Leaf { path: Path; key: string; value: unknown }
/**
 * One field of the result. `one`: a single value. `fields`: an object of single values. `table`: a list of like things, one row
 * each. `raw`: anything else, changed as JSON.
 */
export interface Group { key: string; value: unknown; shape: 'one' | 'fields' | 'table' | 'raw'; leaves: Leaf[]; columns: string[]; sure?: number; sureOf: Record<string, number>; missing: boolean }

/** A list with more columns than this reads better as JSON. */
const MAX_COLUMNS = 12
/** The keys in the order a person reads them. The database sorts them by their length. */
export const readingOrder = (keys: string[]) => Object.keys(inOrder(Object.fromEntries(keys.map((k) => [k, null]))) as Obj)
/** Where `typed` holds that a person took out row `i` of a list. */
export const rowKey = (group: string, i: number) => keyOf([group, i])

const single = (v: unknown) => v === null || v === undefined || typeof v !== 'object'
const flat = (v: unknown): v is Obj => isObj(v) && Object.keys(v).length > 0 && !asFile(v) && Object.values(v).every(single)

export function groupsOf(data: unknown): { groups: Group[]; overall?: number; missing: string[] } {
  if (!isObj(data)) return { groups: [], missing: [] }
  const overall = typeof data.confidence === 'number' ? data.confidence : undefined
  const sureOf = (isObj(data.confidence) ? data.confidence : {}) as Record<string, number>
  const missing = Array.isArray(data.missing) ? data.missing.filter((x): x is string => typeof x === 'string') : []
  const groups = Object.entries(data).filter(([k]) => k !== 'confidence' && k !== 'missing').map(([key, value]): Group => {
    const base = { key, value, sure: typeof sureOf[key] === 'number' ? sureOf[key] : undefined, sureOf, missing: missing.includes(key), columns: [] as string[] }
    if (single(value)) return { ...base, shape: 'one', leaves: [{ path: [key], key, value }] }
    if (flat(value)) return { ...base, shape: 'fields', leaves: Object.entries(value).map(([k, v]) => ({ path: [key, k], key: k, value: v })) }
    if (Array.isArray(value) && value.length && value.length <= 50 && value.every(flat)) {
      const columns = readingOrder([...new Set(value.flatMap((x) => Object.keys(x as Obj)))])
      if (columns.length <= MAX_COLUMNS) return { ...base, shape: 'table', columns, leaves: value.flatMap((x, i) => columns.filter((c) => c in (x as Obj)).map((c) => ({ path: [key, i, c], key: c, value: (x as Obj)[c] }))) }
    }
    return { ...base, shape: 'raw', leaves: [{ path: [key], key, value }] }
  })
  return { groups, overall, missing }
}

export const asText = (v: unknown) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v))
/** What a person typed, as the kind of value that was there. `ok` is false when it cannot be one. */
export function fromText(was: unknown, text: string): { ok: boolean; value: unknown } {
  if (typeof was === 'number') return text.trim() !== '' && !Number.isNaN(Number(text)) ? { ok: true, value: Number(text) } : { ok: false, value: was }
  if (typeof was === 'boolean') return { ok: true, value: text === 'true' }
  if (was === null || was === undefined) return { ok: true, value: text === '' ? was : text }
  if (typeof was === 'object') { try { return { ok: true, value: JSON.parse(text) } } catch { return { ok: false, value: was } } }
  return { ok: true, value: text }
}

const setAt = (v: unknown, path: Path, value: unknown): unknown => {
  if (!path.length) return value
  const [k, ...rest] = path as [string | number, ...Path]
  const copy: any = Array.isArray(v) ? [...v] : { ...(v as Obj) }
  copy[k] = setAt(copy[k], rest, value)
  return copy
}

/**
 * The corrections in what was typed. `changes` holds whole top-level fields, as the answer to a review and the feedback made
 * from it want them; `changed` holds the places a person really touched.
 */
export function correctionsOf(groups: Group[], typed: Record<string, string>): { changes: Obj; changed: { leaf: Leaf; group: string; now: unknown }[]; bad: Leaf[] } {
  const changes: Obj = {}
  const changed: { leaf: Leaf; group: string; now: unknown }[] = []
  const bad: Leaf[] = []
  for (const g of groups) {
    const out = g.shape === 'table' ? (g.value as unknown[]).flatMap((_, i) => (typed[rowKey(g.key, i)] === undefined ? [] : [i])) : []
    for (const leaf of g.leaves) {
      const text = typed[keyOf(leaf.path)]
      if (text === undefined || out.includes(leaf.path[1] as number)) continue
      const to = fromText(leaf.value, text)
      if (!to.ok) { bad.push(leaf); continue }
      if (JSON.stringify(to.value) === JSON.stringify(leaf.value)) continue
      changed.push({ leaf, group: g.key, now: to.value })
      changes[g.key] = setAt(g.key in changes ? changes[g.key] : g.value, leaf.path.slice(1), to.value)
    }
    if (!out.length) continue
    // rows go last, so the places of the other corrections still hold
    for (const i of out) changed.push({ leaf: { path: [g.key, i], key: g.key, value: (g.value as unknown[])[i] }, group: g.key, now: undefined })
    changes[g.key] = ((changes[g.key] ?? g.value) as unknown[]).filter((_, i) => !out.includes(i))
  }
  return { changes, changed, bad }
}

// ---- where a value stands in the original ---------------------------------------------------------------------

export type Spot = [from: number, to: number]
const MAX_SPOTS = 20

/** Every number a written number can mean: "2,210.40" is one thing, "1,234" is 1234 to some and 1.234 to others. */
export function readings(written: string): number[] {
  const t = written.replace(/'/g, '')
  const last = Math.max(t.lastIndexOf('.'), t.lastIndexOf(','))
  if (last < 0) return [Number(t)]
  const whole = Number(t.replace(/[.,]/g, ''))
  const decimal = Number(`${t.slice(0, last).replace(/[.,]/g, '')}.${t.slice(last + 1)}`)
  const kinds = new Set(t.replace(/\d/g, '')).size
  const grouped = /^\d{1,3}([.,]\d{3})+$/.test(t) && kinds === 1
  if (!grouped) return [decimal]
  return t.replace(/\d/g, '').length > 1 ? [whole] : [whole, decimal]
}

/**
 * The places where a value is written in a text, word for word (capitals and line breaks do not matter) or as the same number.
 * Nothing is guessed: "Acme Ltd" is not found in "Acme purchasing", and the 100 of "BX-100" is no quantity.
 */
export function spotsIn(text: string, value: unknown): Spot[] {
  const out: Spot[] = []
  if (typeof value === 'number') {
    for (const m of text.matchAll(/(?<![\p{L}\d_.,-])\d+(?:[.,']\d+)*(?![\p{L}\d_]|[-/]\d)/gu)) if (readings(m[0]).includes(Math.abs(value))) out.push([m.index, m.index + m[0].length])
  } else if (typeof value === 'string') {
    const t = value.trim()
    if (t.length < 2 || t.length > 300) return []
    const words = t.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')
    const edge = (c: string, side: '<!' | '!') => (/[\p{L}\d]/u.test(c) ? `(?${side}[\\p{L}\\d])` : '')
    for (const m of text.matchAll(new RegExp(edge(t[0]!, '<!') + words + edge(t.at(-1)!, '!'), 'giu'))) out.push([m.index, m.index + m[0].length])
  }
  return out.slice(0, MAX_SPOTS)
}

/** A text cut where marks begin and end, each piece with the fields it belongs to. Marks may lie over each other. */
export function piecesOf(text: string, marks: { id: string; spots: Spot[] }[]): { text: string; ids: string[] }[] {
  const cuts = [...new Set([0, text.length, ...marks.flatMap((m) => m.spots.flat())])].sort((a, b) => a - b)
  return cuts.slice(0, -1).map((from, i) => ({ text: text.slice(from, cuts[i + 1]), ids: marks.filter((m) => m.spots.some(([a, b]) => a <= from && b >= cuts[i + 1]!)).map((m) => m.id) }))
}

/** Every text and number inside a value, to look a value up in all of what came in. */
export function wordsOf(v: unknown): string[] {
  if (typeof v === 'string') return [v]
  if (typeof v === 'number') return [String(v)]
  return v !== null && typeof v === 'object' ? Object.values(v).flatMap(wordsOf) : []
}
/** A number, a code or a date is copied from the original; a word like "urgent" is a judgement, and nobody misses it there. */
export const isQuote = (v: unknown) => (typeof v === 'number' ? Math.abs(v) >= 10 : typeof v === 'string' && v.length <= 80 && /\d/.test(v))
/** A value like "invoice" or "urgent" is one of a set: the same word in the original is not where it was read. */
export const isChoice = (v: unknown) => typeof v === 'string' && /^\p{Ll}+$/u.test(v)
export const hasFiles = (v: unknown): boolean => !!asFile(v) || (v !== null && typeof v === 'object' && Object.values(v).some(hasFiles))

// ---- what came in ---------------------------------------------------------------------------------------------

export interface Original { from?: string; to?: string; subject?: string; date?: string; body?: string; rest: Obj }
/** An email or document, whatever its fields are called. */
export function originalOf(source: unknown): Original | undefined {
  if (typeof source === 'string') return { body: source, rest: {} }
  if (!isObj(source)) return undefined
  const text = (...keys: string[]) => keys.find((k) => typeof source[k] === 'string' && (source[k] as string).trim())
  const used = { from: text('from', 'sender'), to: text('to'), subject: text('subject', 'title', 'filename'), date: text('date', 'receivedAt'), body: text('body', 'text', 'content', 'message', 'plain') }
  const taken = new Set<string | undefined>(Object.values(used))
  const out: Original = { rest: Object.fromEntries(Object.entries(source).filter(([k, v]) => !taken.has(k) && v !== null && v !== undefined)) }
  for (const [k, from] of Object.entries(used)) if (from) out[k as keyof typeof used] = source[from] as string
  return out
}
/** One line that tells this item from the others in the list. */
export const titleOf = (source: unknown, otherwise: string): string => {
  const o = originalOf(source)
  return o?.subject ?? o?.body?.trim().split('\n')[0]?.slice(0, 120) ?? otherwise
}

/** The review step adds " Why: ..." to its question. Screens show that part on its own line. */
export function askAndWhy(question: string): [ask: string, why: string] {
  const at = question.indexOf(' Why: ')
  return at < 0 ? [question, ''] : [question.slice(0, at), question.slice(at + 6)]
}
