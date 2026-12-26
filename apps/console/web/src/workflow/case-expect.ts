/** Between what a test case expects as it is written in `tests/cases.yaml` and the fields of the form. */

export type End = 'finished' | 'waiting' | 'failed'
export const ENDS: Record<End, string> = { finished: 'It finishes', waiting: 'It waits for a person', failed: 'It fails' }
/** One checked output: `read.poNumber` and the value as it is typed. */
export interface Check { at: string; value: string }
export interface Expectation { end: End | ''; words: string; path: string[]; checks: Check[] }

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isEnd = (v: unknown): v is End => typeof v === 'string' && v in ENDS

/** A text that would be read as something else (a number, true) is shown in quotes, so it is saved as the text it was. */
export const showValue = (v: unknown): string => (typeof v === 'string' && v && checkValue(v) === v ? v : JSON.stringify(v))
export function checkValue(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text.trim()
  }
}

export function endOf(e: unknown): Expectation {
  if (typeof e === 'string') { const w = e.trim().toLowerCase(); return isEnd(w) ? { end: w, words: '', path: [], checks: [] } : { end: '', words: e, path: [], checks: [] } }
  if (!isObject(e)) return { end: '', words: '', path: [], checks: [] }
  return {
    end: isEnd(e.status) ? e.status : '',
    words: typeof e.text === 'string' ? e.text : '',
    path: Array.isArray(e.path) ? e.path.map(String) : [],
    checks: Object.entries(isObject(e.outputs) ? e.outputs : {}).map(([at, v]) => ({ at, value: showValue(v) })),
  }
}

/** What to write. Anything in the case that the form does not show stays; null when nothing is expected. */
export function expectOf(was: unknown, x: Expectation): Record<string, unknown> | null {
  const { status: _s, text: _t, path: _p, outputs: _o, ...rest } = isObject(was) ? was : {}
  const checks = x.checks.filter((c) => c.at.trim() && c.value.trim())
  const out = {
    ...(x.end ? { status: x.end } : {}),
    ...(x.words ? { text: x.words } : {}),
    ...(x.path.length ? { path: x.path } : {}),
    ...(checks.length ? { outputs: Object.fromEntries(checks.map((c) => [c.at.trim(), checkValue(c.value)])) } : {}),
    ...rest,
  }
  return Object.keys(out).length ? out : null
}
