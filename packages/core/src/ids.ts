import { createHash, randomUUID } from 'node:crypto'

/** Short, readable, unique id such as `run_3f9a...`. */
export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 20)}`
}

/** JSON with sorted keys, so equal values always give equal text. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_k, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    }
    return v
  })
}

export function stableHash(value: unknown): string {
  return createHash('sha256').update(stableStringify(value) ?? 'undefined').digest('hex').slice(0, 32)
}
