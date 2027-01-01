/**
 * The settings of a step that a person can fill in without writing JSON. A part says so itself: a setting with a title in
 * its schema (`.meta({ title, description })`) gets a field here. All others stay under "Other settings". Plain functions;
 * `workflow/PlainSettings.tsx` draws them.
 */
export interface PlainField {
  key: string
  label: string
  help?: string
  kind: 'text' | 'long' | 'number' | 'yes' | 'choice' | 'lines' | 'rows'
  required: boolean
  fallback?: unknown
  options?: string[]
  /** The fields of one row. */
  of?: PlainField[]
  /** Each row has an `id` that the person does not see. */
  ids?: boolean
}
type Row = Record<string, unknown>

const isRow = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v)

export function plainFields(schema: any): PlainField[] {
  const out: PlainField[] = []
  for (const [key, s] of Object.entries<any>(schema?.properties ?? {})) {
    if (typeof s?.title !== 'string') continue
    const base = { key, label: s.title, help: s.description, required: (schema.required ?? []).includes(key), fallback: s.default }
    if (Array.isArray(s.enum)) out.push({ ...base, kind: 'choice', options: s.enum.map(String) })
    else if (s.type === 'boolean') out.push({ ...base, kind: 'yes' })
    else if (s.type === 'number' || s.type === 'integer') out.push({ ...base, kind: 'number' })
    else if (s.type === 'string') out.push({ ...base, kind: s.multiline ? 'long' : 'text' })
    else if (s.type === 'array' && s.items?.type === 'string') out.push({ ...base, kind: 'lines' })
    else if (s.type === 'array' && s.items?.type === 'object') {
      const of = plainFields(s.items)
      if (of.length) out.push({ ...base, kind: 'rows', of, ids: !!s.items.properties.id && !s.items.properties.id.title })
    }
  }
  return out
}

/** Whether the field can show this value. One that it cannot stays in the JSON, so nothing is lost. */
function fits(f: PlainField, v: unknown): boolean {
  if (v === undefined) return true
  switch (f.kind) {
    case 'yes': return typeof v === 'boolean'
    case 'number': return typeof v === 'number'
    case 'choice': return f.options!.includes(v as string)
    case 'lines': return Array.isArray(v) && v.every((x) => typeof x === 'string' && !x.includes('\n'))
    case 'rows': return Array.isArray(v) && v.every((r) => isRow(r) && f.of!.every((x) => fits(x, r[x.key])))
    default: return typeof v === 'string'
  }
}

/** The settings of a step, parted into the fields that have a plain form, their values, and the rest. */
export function splitSettings(fields: PlainField[], config: Row): { shown: PlainField[]; plain: Row; rest: Row } {
  const shown = fields.filter((f) => fits(f, config[f.key]))
  const mine = new Set(shown.map((f) => f.key))
  const part = (want: boolean) => Object.fromEntries(Object.entries(config).filter(([k]) => mine.has(k) === want))
  return { shown, plain: part(true), rest: part(false) }
}

export function newRow(f: PlainField, rows: Row[]): Row {
  if (!f.ids) return {}
  let n = rows.length + 1
  while (rows.some((r) => r.id === `q${n}`)) n++
  return { id: `q${n}` }
}

const nothing = (v: unknown) => v === undefined || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length)

/** The values as workflow.yaml holds them: an empty field is left out, so the part uses its own default. Throws what is wrong, in words. */
export function savedSettings(fields: PlainField[], values: Row): Row {
  const out: Row = { ...values }
  for (const f of fields) {
    let v = out[f.key]
    if (f.kind === 'number' && typeof v === 'string' && v.trim()) {
      v = Number(v)
      if (!Number.isFinite(v)) throw new Error(`"${f.label}" must be a number.`)
    }
    if (f.kind === 'lines' && Array.isArray(v)) v = v.map((x: string) => x.trim()).filter(Boolean)
    if (f.kind === 'rows' && Array.isArray(v)) {
      const typed = f.of!.filter((x) => x.kind !== 'yes' && x.kind !== 'choice')
      v = v.filter((r: Row) => typed.some((x) => !nothing(r[x.key]))).map((r: Row) => savedSettings(f.of!, r))
    }
    // a list that was emptied on purpose is kept when the part would fill it in
    const emptied = Array.isArray(v) && !v.length && Array.isArray(f.fallback) && f.fallback.length > 0
    if (nothing(v) && !emptied) delete out[f.key]
    else out[f.key] = v
  }
  return out
}
