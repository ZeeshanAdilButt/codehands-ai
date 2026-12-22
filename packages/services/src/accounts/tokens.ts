import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

/** A random secret for a session, invitation, reset link or OAuth state. Only its hash is stored. */
export function newToken(prefix = ''): string {
  return prefix + randomBytes(32).toString('base64url')
}

export const hashToken = (t: string): string => createHash('sha256').update(t).digest('hex')

export const newAccountId = (prefix: string): string => `${prefix}_${randomBytes(9).toString('base64url')}`

/** Constant-time string compare for shared keys. */
export function safeEqual(a: string, b: string): boolean {
  const x = createHash('sha256').update(a).digest()
  const y = createHash('sha256').update(b).digest()
  return timingSafeEqual(x, y)
}

/** PKCE: a verifier and its S256 challenge. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}
