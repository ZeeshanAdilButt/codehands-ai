/** A request the caller can fix (bad cron, unknown model, already decided). The API turns it into a 400 or 409. */
export class QualityError extends Error {
  override name = 'QualityError'
  constructor(readonly status: 400 | 409, message: string) {
    super(message)
  }
}

export const iso = (d: unknown) => (d ? new Date(d as any).toISOString() : null)

/** Pulls a JSON object out of a model answer: the structured field, or text with optional code fences. */
export function parseModelJson(res: { json?: unknown; text: string }): any {
  if (res.json !== undefined && res.json !== null) return res.json
  const t = res.text.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)```$/.exec(t)
  const body = fenced ? fenced[1] : t
  try {
    return JSON.parse(body)
  } catch {
    const m = /\{[\s\S]*\}/.exec(body)
    if (m) {
      try {
        return JSON.parse(m[0])
      } catch {
        /* fall through */
      }
    }
    return undefined
  }
}

/** Value at a dotted path, for picking the part of a run output a test compares. */
export function pickPath(value: unknown, path?: string): unknown {
  if (!path) return value
  let cur: any = value
  for (const seg of path.split('.')) {
    if (cur === null || cur === undefined) return undefined
    cur = cur[seg]
  }
  return cur
}
