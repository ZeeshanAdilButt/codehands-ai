/** Numbers and times as people read them. */
export const count = (n: number) => n.toLocaleString('en-US')
export const money = (n: number) => (n === 0 ? '$0' : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
export const percent = (n: number | null) => (n === null ? 'None yet' : `${(n * 100).toFixed(n > 0 && n < 0.1 ? 1 : 0)}%`)
export function time(ms: number | null): string {
  if (ms === null) return 'None yet'
  if (ms < 1000) return ms < 10 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`
  if (ms < 59_995) return `${(ms / 1000).toFixed(2)}s`
  const s = Math.round(ms / 1000)
  return s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}
export function ago(at: number, now: number): string {
  const m = Math.floor((now - at) / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  if (m < 1440) return `${Math.floor(m / 60)} h ago`
  return new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}
export const moment = (at: number) => new Date(at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'medium' })

/** A run that has said nothing for this long will not end any more: its program was stopped. */
const QUIET_MS = 3_600_000
export type Look = 'ok' | 'error' | 'running' | 'quiet'
export function stateOf(t: { status: string; updatedAt?: number }, now: number): [Look, string] {
  if (t.status === 'ok') return ['ok', 'Success']
  if (t.status === 'error') return ['error', 'Error']
  if (t.status === 'running') return t.updatedAt !== undefined && now - t.updatedAt > QUIET_MS ? ['quiet', 'Never finished'] : ['running', 'Running']
  return ['quiet', t.status === 'skipped' ? 'Skipped' : 'Cancelled']
}

/** An input or output as text: plain words as they are, the words of a chat, anything else as JSON. */
export function readable(value: unknown): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>
    if (typeof v.cutTo === 'string' && typeof v.fullLength === 'number') return `${v.cutTo}\n\n(Cut here. The whole text has ${count(v.fullLength)} characters.)`
    const keys = Object.keys(v)
    if (keys.length === 1 && typeof v[keys[0]!] === 'string') return v[keys[0]!] as string
    const said = (m: unknown) => m && typeof m === 'object' && typeof (m as any).role === 'string' && typeof (m as any).content === 'string' && Object.keys(m as object).length === 2 ? `${(m as any).role}: ${(m as any).content}` : null
    if (Array.isArray(value) && value.length && value.every(said)) return value.map(said).join('\n\n')
    if (said(value)) return said(value)!
  }
  return JSON.stringify(value, null, 2)
}
