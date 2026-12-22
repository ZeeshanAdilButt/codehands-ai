/** Finds one JSON value in a model answer: plain, fenced, or surrounded by words. */
export function tryParseJson(text: string): unknown {
  const t = text.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(t)
  for (const body of [t, fenced?.[1] ?? '']) {
    if (!body) continue
    try {
      return JSON.parse(body)
    } catch {
      /* try the next form */
    }
  }
  const first = t.indexOf('{')
  const last = t.lastIndexOf('}')
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(t.slice(first, last + 1))
    } catch {
      return undefined
    }
  }
  return undefined
}
