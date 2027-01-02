/**
 * Who is looking at the dashboard. Cloudflare Access signs people in before they reach us and sends a signed token
 * with each request. We check that token ourselves, so an address that Access was not set up for shows nothing.
 */
export interface AccessSettings { /** Such as `codehands.cloudflareaccess.com`. */ team: string; /** The audience tag of the Access application. */ aud: string }

type Jwk = JsonWebKey & { kid?: string }
const kept = new Map<string, { at: number; keys: Jwk[] }>()
const KEEP_MS = 3_600_000
/** A token that names an unknown key makes us ask again, but not more often than this. */
const AGAIN_MS = 10_000

const bytes = (part: string) => Uint8Array.from(atob(part.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
const json = (part: string): Record<string, unknown> => JSON.parse(new TextDecoder().decode(bytes(part)))

async function keyFor(team: string, kid: unknown, now: number, ask: typeof fetch): Promise<Jwk | undefined> {
  const have = kept.get(team)
  const found = have?.keys.find((k) => k.kid === kid)
  if (have && now - have.at < (found ? KEEP_MS : AGAIN_MS)) return found
  const res = await ask(`https://${team}/cdn-cgi/access/certs`)
  if (!res.ok) return found
  const { keys } = (await res.json()) as { keys: Jwk[] }
  kept.set(team, { at: now, keys })
  return keys.find((k) => k.kid === kid)
}

/** The email in a good token, or nothing. */
export async function signedIn(token: string | undefined, s: AccessSettings, now: number, ask: typeof fetch = fetch): Promise<string | null> {
  const [head, body, signature, more] = (token ?? '').split('.')
  if (!head || !body || !signature || more !== undefined) return null
  try {
    const { alg, kid } = json(head)
    if (alg !== 'RS256') return null
    const jwk = await keyFor(s.team, kid, now, ask)
    if (!jwk) return null
    const rsa = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
    const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e }, rsa, false, ['verify'])
    if (!(await crypto.subtle.verify(rsa, key, bytes(signature), new TextEncoder().encode(`${head}.${body}`)))) return null
    const c = json(body)
    const forUs = Array.isArray(c.aud) ? c.aud.includes(s.aud) : c.aud === s.aud
    if (!forUs || c.iss !== `https://${s.team}` || typeof c.exp !== 'number' || c.exp * 1000 <= now || (typeof c.nbf === 'number' && c.nbf * 1000 > now + 60_000)) return null
    return typeof c.email === 'string' && c.email ? c.email : null
  } catch {
    return null
  }
}
