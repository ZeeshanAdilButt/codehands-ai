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

/** Corrections typed by a person: a JSON object, or lines like `qty = 20` and `customerName: Acme`. */
export function parseChanges(text: string): { changes: Record<string, unknown>; comment?: string } {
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
    const m = /^\s*([A-Za-z_][\w.]*)\s*[:=]\s*(.+?)\s*$/.exec(line)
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

export function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font:16px system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}pre{background:#f3f3f3;padding:1rem;overflow:auto;white-space:pre-wrap}label{display:block;margin:1rem 0}textarea,input{display:block;width:100%;box-sizing:border-box;padding:.5rem;margin-top:.25rem;font:inherit}button{padding:.6rem 1.2rem;font:inherit}</style></head><body><h1>${title}</h1>${body}</body></html>`
}
