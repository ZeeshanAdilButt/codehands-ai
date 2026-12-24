import { createHmac, timingSafeEqual } from 'node:crypto'

const eqSafe = (a: string, b: string) => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** Slack signs what it sends: `v0=` + HMAC-SHA256 of `v0:{timestamp}:{raw body}`, refused when more than 5 minutes off. */
export function verifySlackSignature(signingSecret: string, headers: Record<string, string | undefined>, rawBody: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const h = (k: string) => headers[k] ?? headers[k.toLowerCase()]
  const ts = h('x-slack-request-timestamp')
  const sig = h('x-slack-signature')
  if (!ts || !sig || Math.abs(nowSec - Number(ts)) > 300) return false
  return eqSafe(`v0=${createHmac('sha256', signingSecret).update(`v0:${ts}:${rawBody}`).digest('hex')}`, sig)
}
