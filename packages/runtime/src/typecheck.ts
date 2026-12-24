import { z } from 'zod'
import { splitPath } from '@ap/core'

/** Mapping type checks work on JSON Schema, which every Zod contract can produce. */
export type JSchema = Record<string, any>

export function toJson(schema: z.ZodType, io: 'input' | 'output'): JSchema {
  // a box run apart from the server brings its own, made where its real shapes are (builder/src/isolation)
  const kept = (schema as { jsonSchema?: Record<string, JSchema | undefined> }).jsonSchema?.[io]
  if (kept) return structuredClone(kept)
  return z.toJSONSchema(schema, { io, unrepresentable: 'any', reused: 'inline', cycles: 'ref' } as any) as JSchema
}

const isAny = (s: JSchema | undefined) => !s || Object.keys(s).filter((k) => !['$schema', 'description', 'title', 'default'].includes(k)).length === 0

function typesOf(s: JSchema): string[] {
  if (s.const !== undefined) return [typeOfValue(s.const)]
  if (s.enum) return [...new Set((s.enum as unknown[]).map(typeOfValue))]
  if (Array.isArray(s.type)) return s.type
  if (s.type) return [s.type]
  if (s.properties) return ['object']
  if (s.items) return ['array']
  return []
}
function typeOfValue(v: unknown): string {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number'
  return typeof v
}

/** Result of walking a path through a schema. */
export interface PathType {
  schema: JSchema
  /** True when some step may be missing, so the value can be undefined. */
  maybeMissing: boolean
}

export function typeAtPath(root: JSchema, path: string[]): PathType | { error: string } {
  let cur = root
  let maybeMissing = false
  const walked: string[] = []
  for (const seg of path) {
    walked.push(seg)
    if (isAny(cur)) return { schema: {}, maybeMissing }
    if (cur.anyOf || cur.oneOf) {
      // nullable or union: walk into the first object-like branch
      const branches = (cur.anyOf ?? cur.oneOf) as JSchema[]
      const nonNull = branches.filter((b) => b.type !== 'null')
      if (nonNull.length !== branches.length) maybeMissing = true
      if (nonNull.length !== 1) return { schema: {}, maybeMissing }
      cur = nonNull[0]
    }
    if (cur.type === 'array' || cur.items) {
      if (!/^\d+$/.test(seg)) return { error: `"${walked.join('.')}": a list has no field "${seg}"` }
      cur = cur.items ?? {}
      maybeMissing = true
      continue
    }
    if (cur.properties || cur.type === 'object') {
      const prop = cur.properties?.[seg]
      if (prop) {
        if (!(cur.required ?? []).includes(seg)) maybeMissing = true
        cur = prop
        continue
      }
      if (cur.additionalProperties && typeof cur.additionalProperties === 'object') {
        cur = cur.additionalProperties
        maybeMissing = true
        continue
      }
      if (isAny(cur.additionalProperties) && !cur.properties) return { schema: {}, maybeMissing: true }
      return { error: `no field "${seg}" (at "${walked.join('.')}")` }
    }
    return { error: `"${walked.slice(0, -1).join('.') || '(root)'}" has type ${typesOf(cur).join('|') || 'unknown'}, it has no field "${seg}"` }
  }
  return { schema: cur, maybeMissing }
}

/** null when `src` can be given to `dst`; otherwise a short reason. */
export function assignable(src: JSchema, dst: JSchema, at = ''): string | null {
  const where = at ? ` at ${at}` : ''
  if (isAny(dst) || isAny(src)) return null
  if (src.anyOf || src.oneOf) {
    for (const b of (src.anyOf ?? src.oneOf) as JSchema[]) {
      const r = assignable(b, dst, at)
      if (r) return r
    }
    return null
  }
  if (dst.anyOf || dst.oneOf) {
    const bs = (dst.anyOf ?? dst.oneOf) as JSchema[]
    return bs.some((b) => assignable(src, b, at) === null) ? null : `${describe(src)} does not fit ${describe(dst)}${where}`
  }
  const st = typesOf(src)
  const dt = typesOf(dst)
  if (dt.length && st.length) {
    const ok = st.every((t) => dt.includes(t) || (t === 'integer' && dt.includes('number')))
    if (!ok) return `${describe(src)} does not fit ${describe(dst)}${where}`
  }
  if (dst.enum || dst.const !== undefined) {
    const allowed = new Set((dst.enum ?? [dst.const]) as unknown[])
    const vals = src.enum ?? (src.const !== undefined ? [src.const] : null)
    if (!vals) return `${describe(src)} may be any value, but ${describe(dst)} only allows ${[...allowed].join(', ')}${where}`
    const bad = (vals as unknown[]).filter((v) => !allowed.has(v))
    if (bad.length) return `value ${bad.join(', ')} is not allowed by ${describe(dst)}${where}`
  }
  if ((dst.type === 'object' || dst.properties) && (src.type === 'object' || src.properties)) {
    for (const key of (dst.required ?? []) as string[]) {
      const sp = src.properties?.[key]
      if (!sp) {
        if (isAny(src.additionalProperties) && !src.properties) continue
        return `missing field "${key}"${where}`
      }
      if (!(src.required ?? []).includes(key)) return `field "${key}" may be missing${where}`
    }
    for (const [key, dp] of Object.entries<JSchema>(dst.properties ?? {})) {
      const sp = src.properties?.[key]
      if (!sp) continue
      const r = assignable(sp, dp, `${at ? at + '.' : ''}${key}`)
      if (r) return r
    }
  }
  if ((dst.type === 'array' || dst.items) && (src.type === 'array' || src.items)) {
    const r = assignable(src.items ?? {}, dst.items ?? {}, `${at}[]`)
    if (r) return r
  }
  return null
}

export function describe(s: JSchema): string {
  if (s.enum) return `one of ${(s.enum as unknown[]).join('|')}`
  if (s.const !== undefined) return `"${String(s.const)}"`
  if (s.anyOf) return (s.anyOf as JSchema[]).map(describe).join(' or ')
  const t = typesOf(s)
  if (t.length) {
    if (t[0] === 'array') return `list of ${describe(s.items ?? {})}`
    return t.join('|')
  }
  return 'any'
}

/** Schema for a literal value written in a mapping. */
export function literalSchema(v: unknown): JSchema {
  if (v === null) return { type: 'null' }
  if (Array.isArray(v)) return { type: 'array', items: {} }
  if (typeof v === 'object') return { type: 'object' }
  return { type: typeOfValue(v) }
}

export { splitPath }
