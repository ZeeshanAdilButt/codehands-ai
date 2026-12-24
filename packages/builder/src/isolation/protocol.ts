/**
 * The frames between the server and a box process: one JSON object per line. `Date`, bytes and `bigint` are tagged so
 * the other side gets what in-process code would have got. The child has its own copy of these two functions in
 * `host-source.ts`; change both together.
 */

/** A line longer than this from a box ends its process. */
export const MAX_FRAME = 64 * 1024 * 1024
/** Calls of one box that are answered at once. The child holds the rest back. */
export const MAX_CALLS = 64

function replacer(this: Record<string, unknown>, key: string, value: unknown): unknown {
  const raw = this[key] // `toJSON` has already run on `value`
  if (raw instanceof Date) return { $ap: 'date', v: Number.isNaN(raw.getTime()) ? null : raw.toISOString() }
  if (raw instanceof Uint8Array) return { $ap: 'bytes', v: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('base64'), b: Buffer.isBuffer(raw) }
  if (typeof raw === 'bigint') return { $ap: 'big', v: String(raw) }
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Object.hasOwn(raw, '$ap')) return { $ap: 'own', v: Object.entries(raw) }
  return value
}

function reviver(_key: string, value: any): unknown {
  if (!value || typeof value !== 'object' || typeof value.$ap !== 'string') return value
  if (value.$ap === 'date') return new Date(value.v ?? NaN)
  if (value.$ap === 'bytes') {
    const b = Buffer.from(String(value.v), 'base64')
    return value.b ? b : new Uint8Array(b)
  }
  if (value.$ap === 'big') return BigInt(value.v)
  if (value.$ap === 'own') return Object.fromEntries(value.v)
  return value
}

export const encode = (message: unknown): string => JSON.stringify(message, replacer)
export const decode = (line: string): any => JSON.parse(line, reviver)
