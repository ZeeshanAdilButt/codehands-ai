/** Data a client has to read or approve, as labelled rows instead of JSON. One level of nesting is opened. */
export type Row = { label: string; text: string } | { label: string; columns: string[]; table: string[][] }

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const words = (key: string) => {
  const s = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase()
  return s.charAt(0).toUpperCase() + s.slice(1)
}
const plain = (v: unknown): string => (v === null || v === undefined || v === '' ? '-' : typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v))
const flat = (v: unknown) => v === null || typeof v !== 'object'
/** A value in one cell: a small flat object is read out, anything deeper is left to "Show the full data". */
function text(v: unknown): string {
  if (flat(v)) return plain(v)
  if (Array.isArray(v)) return v.every(flat) ? v.map(plain).join(', ') || '-' : 'see the full data'
  const entries = Object.entries(v as object)
  if (!entries.length) return '-'
  return entries.length <= 6 && entries.every(([, x]) => flat(x)) ? entries.map(([k, x]) => `${words(k)}: ${plain(x)}`).join(', ') : 'see the full data'
}

function row(label: string, v: unknown): Row {
  if (Array.isArray(v) && v.length && v.every(isObject)) {
    const keys = [...new Set(v.flatMap((x) => Object.keys(x)))]
    return { label, columns: keys.map(words), table: v.map((x) => keys.map((k) => text(x[k]))) }
  }
  if (Array.isArray(v)) return { label, text: v.length ? v.map(text).join(', ') : '-' }
  return { label, text: text(v) }
}

export function rows(data: unknown): Row[] {
  if (data === null || data === undefined) return []
  // a workflow with no output of its own gives back what every step made, under "nodes"
  if (isObject(data) && Object.keys(data).length === 1 && isObject(data.nodes)) return rows(data.nodes)
  if (!isObject(data)) return [row(Array.isArray(data) ? 'Items' : 'Value', data)]
  return Object.entries(data).flatMap(([k, v]) => (isObject(v) && Object.keys(v).length ? Object.entries(v).map(([k2, v2]) => row(`${words(k)}, ${words(k2).toLowerCase()}`, v2)) : [row(words(k), v)]))
}
