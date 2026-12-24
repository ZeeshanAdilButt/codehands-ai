import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * What a review answered outside the console needs: signed links, the corrections a person types and the small page.
 * The answer itself is always the console's own `answerReview` call (packages/services/src/review-answers.ts).
 */

// ------------------------------------------------------------------ tokens

export interface LinkPayload {
  t: string
  r: string
  /** The address the link was made for; who answers with it. */
  to?: string
  /** expiry, epoch seconds */
  e: number
}

/** Signed, expiring token for a review link: the workspace, the review and, for a member's own link, the address. */
export function signLink(secret: string, p: LinkPayload): string {
  const body = Buffer.from(JSON.stringify(p)).toString('base64url')
  const sig = createHmac('sha256', secret).update(body).digest('base64url')
  return `${body}.${sig}`
}
export function verifyLink(secret: string, token: string, nowSec = Math.floor(Date.now() / 1000)): LinkPayload | undefined {
  const [body, sig] = token.split('.')
  if (!body || !sig) return undefined
  const want = createHmac('sha256', secret).update(body).digest()
  let got: Buffer
  try {
    got = Buffer.from(sig, 'base64url')
  } catch {
    return undefined
  }
  if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as LinkPayload
    return p.e >= nowSec ? p : undefined
  } catch {
    return undefined
  }
}

// ------------------------------------------------------------------ text helpers

/** A field name as a person reads it: `contactName` is "Contact name". */
export function fieldLabel(key: string): string {
  const s = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase()
  return s.charAt(0).toUpperCase() + s.slice(1)
}

/**
 * Corrections typed by a person: a JSON object, or lines like `qty = 20` and `customerName: Acme`.
 * `fields` are the names of the data: a line may name one by its name or by the label shown for it.
 */
export function parseChanges(text: string, fields: string[] = []): { changes: Record<string, unknown>; comment?: string } {
  const t = text.trim()
  if (!t) return { changes: {} }
  if (t.startsWith('{')) {
    try {
      const o = JSON.parse(t)
      if (o && typeof o === 'object' && !Array.isArray(o)) return { changes: o }
    } catch {
      /* fall through to lines */
    }
  }
  const changes: Record<string, unknown> = {}
  const rest: string[] = []
  for (const line of t.split(/\r?\n/)) {
    const typed = /^\s*([^:=]+?)\s*[:=]\s*(.+?)\s*$/.exec(line)
    const said = typed?.[1].toLowerCase()
    const field = fields.find((f) => f.toLowerCase() === said || fieldLabel(f).toLowerCase() === said)
    const m = typed && (field || /^[A-Za-z_][\w.]*$/.test(typed[1])) ? [line, field ?? typed[1], typed[2]] : undefined
    if (!m) {
      if (line.trim()) rest.push(line.trim())
      continue
    }
    let v: unknown = m[2]
    try {
      v = JSON.parse(m[2])
    } catch {
      /* keep the text */
    }
    changes[m[1]] = v
  }
  return { changes, comment: rest.length ? rest.join(' ') : undefined }
}

export function summarize(data: unknown, max = 1500): string {
  let s: string
  try {
    s = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
  } catch {
    s = String(data)
  }
  return s.length > max ? `${s.slice(0, max)}\n... (${s.length - max} more characters, open the console)` : s
}

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** Data as named rows for a person, escaped. A long value is cut and says so. */
export function dataRows(data: unknown, max = 4000): string {
  let left = max
  const value = (v: unknown): string => {
    if (v && typeof v === 'object') {
      const entries = Array.isArray(v) ? v.map((x, i) => [String(i + 1), x] as const) : Object.entries(v).map(([k, x]) => [fieldLabel(k), x] as const)
      if (!entries.length) return '-'
      const rows: string[] = []
      for (const [name, x] of entries) {
        if (left <= 0) {
          rows.push('<dt>More</dt><dd>Not all of it fits here. Open the console to see the rest.</dd>')
          break
        }
        left -= name.length
        rows.push(`<dt>${escapeHtml(name)}</dt><dd>${value(x)}</dd>`)
      }
      return `<dl>${rows.join('')}</dl>`
    }
    const s = v === null || v === undefined || v === '' ? '-' : typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v)
    const shown = s.slice(0, Math.max(left, 0))
    left -= shown.length
    return escapeHtml(shown.length < s.length ? `${shown}... (cut, open the console)` : shown)
  }
  return value(data)
}

export function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>:root{color-scheme:light dark}body{font:16px system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}dl{margin:.5rem 0}dt{font-weight:600}dd{margin:0 0 .6rem;padding-left:.75rem;border-left:2px solid #8884;white-space:pre-wrap;overflow-wrap:anywhere}[role=alert]{border:2px solid #c60;padding:.5rem .75rem}label{display:block;margin:1rem 0}textarea,input{display:block;width:100%;box-sizing:border-box;padding:.5rem;margin-top:.25rem;font:inherit}button{padding:.6rem 1.2rem;margin:0 .25rem .5rem 0;font:inherit}</style></head><body><h1>${title}</h1>${body}</body></html>`
}
