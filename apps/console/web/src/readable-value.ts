/**
 * How a recorded value is shown to a person: a label for a key, dates and money in words, a list of like things as a table, a
 * hidden value as what it is. Everything here is plain functions; `Readable.tsx` draws them.
 */

export type Obj = Record<string, unknown>
export const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v)
export const isEmpty = (v: unknown) => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length)

/** Rows of a table, entries of an object and depth shown before a person asks for more. */
export const MAX_ROWS = 25
export const MAX_FIELDS = 40
export const MAX_COLUMNS = 7
export const MAX_DEPTH = 5
/** Text longer than this, or with more lines, is folded. */
export const LONG_TEXT = 420
export const LONG_LINES = 8

// ---- labels ---------------------------------------------------------------------------------------------------

const UPPER = new Set(['id', 'url', 'po', 'vat', 'sku', 'erp', 'crm', 'csv', 'pdf', 'usd', 'eur', 'gbp', 'api', 'html', 'json', 'iban', 'http', 'ip', 'uk', 'us', 'eu'])
/** `customerName`, `customer_name` and `customer-name` all read "Customer name"; `poNumber` reads "PO number". */
export function labelOf(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/[\s_-]+/).filter(Boolean)
  // a name somebody wrote stays as written; only keys of code are turned into words
  if (!words.length || !/^[\w-]+$/.test(key)) return key
  return words.map((w, i) => (UPPER.has(w.toLowerCase()) ? w.toUpperCase() : /^[A-Z]{2,}$/.test(w) ? w : i ? w.toLowerCase() : w[0]!.toUpperCase() + w.slice(1).toLowerCase())).join(' ')
}

// ---- hidden values --------------------------------------------------------------------------------------------

const HIDDEN: Record<string, string> = {
  EMAIL: 'email address', PHONE: 'phone number', NAME: 'name', IP: 'network address', CARD: 'card number', NATIONAL_ID: 'national ID', GMAIL: 'email address', SLACK: 'Slack user', SECRET: 'password or key', CUSTOM: 'value',
}
export type Part = { text: string } | { hidden: string }
/** A text with its hidden places set apart. `[REDACTED_EMAIL]` becomes "email address". */
export function splitHidden(text: string): Part[] {
  const out: Part[] = []
  let at = 0
  for (const m of text.matchAll(/\[REDACTED_([A-Z_]+)\]/g)) {
    if (m.index > at) out.push({ text: text.slice(at, m.index) })
    out.push({ hidden: HIDDEN[m[1]!] ?? 'value' })
    at = m.index + m[0].length
  }
  if (at < text.length || !out.length) out.push({ text: text.slice(at) })
  return out
}

/** A text for one line, with the hidden places in words. */
export const inWords = (text: string) => splitHidden(text).map((p) => ('hidden' in p ? `(${p.hidden} hidden)` : p.text)).join('')

// ---- single values --------------------------------------------------------------------------------------------

/** An ISO date, or an ISO date with a time. Anything else stays the text it is: 01/02/2026 means two different days. */
export function asDate(s: string): { text: string; exact: string } | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(s)
  if (!m) return undefined
  // a day has no time zone: it is written as the day it says, wherever the reader is
  const day = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!))
  if (day.getUTCMonth() !== +m[2]! - 1 || day.getUTCDate() !== +m[3]!) return undefined
  if (!m[4]) return { text: day.toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' }), exact: s }
  const time = new Date(s)
  // a time without a zone is somebody's local time: it is not moved to the reader's
  if (Number.isNaN(time.getTime()) || !m[7]) return { text: s.replace('T', ' '), exact: s }
  return { text: time.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }), exact: s }
}

/** Only web addresses become links; `javascript:` and the like stay text. */
export function asLink(s: string): string | undefined {
  if (!/^https?:\/\/\S+$/i.test(s) || /\[REDACTED_/.test(s)) return undefined
  try { return new URL(s).href } catch { return undefined }
}

const MONEY = /(^|_)(total|subtotal|amount|price|cost|tax|vat|fee|balance|due|discount|shipping|net|gross|value)($|_)/
const CURRENCY = /^[A-Z]{3}$/
/** The currency an object names for its own amounts. */
export const currencyOf = (o: unknown): string | undefined => {
  const c = isObj(o) ? o.currency ?? o.currencyCode ?? o.currency_code : undefined
  return typeof c === 'string' && CURRENCY.test(c) ? c : undefined
}
/** An amount with its currency, and only when the data says which one it is. */
export function asMoney(key: string, v: unknown, currency?: string): string | undefined {
  if (typeof v !== 'number' || !currency || !MONEY.test(key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase())) return undefined
  try { return v.toLocaleString(undefined, { style: 'currency', currency }) } catch { return undefined }
}

/** A stored document: the file itself is not in the data, only where it is kept. */
export function asFile(v: unknown): { name: string; ref: string; type?: string } | undefined {
  if (!isObj(v) || typeof v.ref !== 'string' || typeof v.filename !== 'string') return undefined
  return { name: v.filename, ref: v.ref, ...(typeof v.contentType === 'string' ? { type: v.contentType } : {}) }
}

export const isLong = (s: string) => s.length > LONG_TEXT || s.split('\n').length > LONG_LINES
/** The start of a long text, cut at the end of a word. */
export const headOf = (s: string) => {
  const cut = s.split('\n').slice(0, LONG_LINES).join('\n').slice(0, LONG_TEXT)
  return cut.length < s.length ? cut.replace(/\s+\S*$/, '') : cut
}

/** Data somebody put into a text: a model's answer is often JSON, sometimes inside a code fence. */
export function parsedJson(s: string): Obj | unknown[] | undefined {
  const t = s.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/, '$1').trim()
  if (!/^[[{]/.test(t)) return undefined
  try {
    const v = JSON.parse(t) as unknown
    return isObj(v) || Array.isArray(v) ? v : undefined
  } catch { return undefined }
}

// ---- objects --------------------------------------------------------------------------------------------------

/**
 * The fields of an object in reading order: the short ones, then the long texts, then what has fields of its own. The database
 * keeps no order of its own (it sorts keys by their length), so nothing a person chose is lost.
 */
export function fieldsOf(o: Obj): [string, unknown][] {
  const rank = ([, v]: [string, unknown]) => (typeof v === 'string' ? (isLong(v) || v.includes('\n') ? 1 : 0) : isEmpty(v) || typeof v !== 'object' ? 0 : 2)
  return Object.entries(o).sort((a, b) => rank(a) - rank(b))
}

// ---- what a model was sent --------------------------------------------------------------------------------------

/** How the platform adds the customer's own text and the memories to a prompt (packages/services/src/prompts.ts). */
const CUSTOMER_HEAD = '\n\nExtra instructions for this customer:\n'
const MEMORY_HEAD = '\n\nThings to remember (approved by a person):\n'
export interface PromptPart { kind: 'prompt' | 'customer' | 'memory'; text: string }
/** A sent prompt taken apart again, but only into parts the record says it had: anybody can write such a line in a prompt. */
export function promptParts(sent: string, had: { customer: boolean; memory: boolean }): PromptPart[] {
  const out: PromptPart[] = []
  let rest = sent
  const m = had.memory ? rest.lastIndexOf(MEMORY_HEAD) : -1
  if (m >= 0) { out.unshift({ kind: 'memory', text: rest.slice(m + MEMORY_HEAD.length) }); rest = rest.slice(0, m) }
  const c = had.customer ? rest.lastIndexOf(CUSTOMER_HEAD) : -1
  if (c >= 0) { out.unshift({ kind: 'customer', text: rest.slice(c + CUSTOMER_HEAD.length) }); rest = rest.slice(0, c) }
  return [{ kind: 'prompt', text: rest }, ...out]
}

// ---- tables ---------------------------------------------------------------------------------------------------

const plain = (v: unknown) => v === null || v === undefined || typeof v !== 'object'
/** The columns of a list of like things, or undefined when the list reads better one by one. */
export function columnsOf(list: unknown[]): string[] | undefined {
  if (list.length < 2 || !list.every((x) => isObj(x) && Object.keys(x).length > 0)) return undefined
  // documents are names to open, not rows
  if (list.every(asFile)) return undefined
  const rows = list as Obj[]
  const count = new Map<string, number>()
  for (const r of rows) for (const k of Object.keys(r)) count.set(k, (count.get(k) ?? 0) + 1)
  const keys = [...count.keys()]
  if (keys.length > MAX_COLUMNS) return undefined
  // like things: most rows have most columns, and what is in them fits a cell
  const filled = [...count.values()].reduce((a, b) => a + b, 0) / (keys.length * rows.length)
  const fits = rows.every((r) => Object.values(r).every((v) => (plain(v) || (Array.isArray(v) && v.length <= 4 && v.every(plain))) && !(typeof v === 'string' && v.length > 160)))
  return filled >= 0.6 && fits ? keys : undefined
}
export const isNumeric = (rows: Obj[], key: string) => rows.some((r) => typeof r[key] === 'number') && rows.every((r) => r[key] === null || r[key] === undefined || typeof r[key] === 'number')

/**
 * The result of a for-each as a person reads it. It is recorded per item as `{ index, nodes: { box: output }, ports }`: here one row
 * per item, with what its box gave. With several boxes inside, one column or part per box.
 */
export function eachResults(v: unknown): Obj[] | undefined {
  if (!Array.isArray(v) || !v.length || !v.every((x) => isObj(x) && typeof x.index === 'number' && isObj(x.nodes) && isObj(x.ports))) return undefined
  return (v as { index: number; nodes: Obj }[]).map(({ index, nodes }) => {
    const [only, ...rest] = Object.values(nodes)
    return !rest.length && isObj(only) && !('item' in only) ? { item: index + 1, ...only } : { item: index + 1, ...nodes }
  })
}
/** The value with the results of a for-each arranged, wherever they are at the top of it. */
export const arranged = (v: unknown): unknown => eachResults(v) ?? (isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, eachResults(x) ?? x])) : v)

// ---- search and size ------------------------------------------------------------------------------------------

/** How many single values there are, counted only up to `max`. */
export function leaves(v: unknown, max = 1000): number {
  if (plain(v)) return 1
  let n = 0
  for (const x of Object.values(v as object)) {
    n += leaves(x, max - n)
    if (n >= max) return n
  }
  return n
}

/** The value with only what matches the words: by a field's name or label, or by its value. Undefined when nothing does. */
export function filterValue(v: unknown, words: string): unknown {
  const q = words.trim().toLowerCase()
  if (!q) return v
  if (plain(v)) return String(v ?? '').toLowerCase().includes(q) ? v : undefined
  if (Array.isArray(v)) {
    const some = v.map((x) => filterValue(x, q)).filter((x) => x !== undefined)
    return some.length ? some : undefined
  }
  const some = Object.entries(v as Obj).flatMap(([k, x]) => {
    if (k.toLowerCase().includes(q) || labelOf(k).toLowerCase().includes(q)) return [[k, x] as const]
    const kept = filterValue(x, q)
    return kept === undefined ? [] : [[k, kept] as const]
  })
  return some.length ? Object.fromEntries(some) : undefined
}

/** One line for a folded value: "3 fields", "12 rows", or the text itself. */
export function summaryOf(v: unknown): string {
  if (isEmpty(v)) return 'empty'
  if (Array.isArray(v)) return `${v.length.toLocaleString()} ${v.length === 1 ? 'entry' : 'entries'}`
  if (isObj(v)) {
    const n = Object.keys(v).length
    return `${n} ${n === 1 ? 'field' : 'fields'}`
  }
  return String(v)
}
