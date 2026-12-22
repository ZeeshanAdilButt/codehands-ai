import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto'

export interface ScryptCost {
  N: number
  r: number
  p: number
}

/** About 100 ms and 32 MB per hash on a laptop. Tests pass a cheap cost. */
export const DEFAULT_COST: ScryptCost = { N: 2 ** 15, r: 8, p: 1 }
const KEYLEN = 64

function derive(password: string, salt: Buffer, c: ScryptCost): Promise<Buffer> {
  const opts: ScryptOptions = { N: c.N, r: c.r, p: c.p, maxmem: 256 * c.N * c.r }
  return new Promise((res, rej) => scrypt(password.normalize('NFKC'), salt, KEYLEN, opts, (e, k) => (e ? rej(e) : res(k))))
}

/** `scrypt$N$r$p$salt$hash`, every part base64. The cost is stored so it can be raised later. */
export async function hashPassword(password: string, cost: ScryptCost = DEFAULT_COST): Promise<string> {
  const salt = randomBytes(16)
  const key = await derive(password, salt, cost)
  return ['scrypt', cost.N, cost.r, cost.p, salt.toString('base64'), key.toString('base64')].join('$')
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, N, r, p, salt, hash] = stored.split('$')
  if (alg !== 'scrypt' || !salt || !hash) return false
  const want = Buffer.from(hash, 'base64')
  const got = await derive(password, Buffer.from(salt, 'base64'), { N: Number(N), r: Number(r), p: Number(p) })
  return got.length === want.length && timingSafeEqual(got, want)
}

/** True when the stored hash was made with a weaker cost than the current one. */
export function needsRehash(stored: string, cost: ScryptCost = DEFAULT_COST): boolean {
  const [alg, N, r, p] = stored.split('$')
  return alg !== 'scrypt' || Number(N) < cost.N || Number(r) < cost.r || Number(p) < cost.p
}

const COMMON = new Set([
  'password', 'password1', 'password123', 'passw0rd', 'qwerty', 'qwertyuiop', 'letmein', 'welcome', 'welcome1', 'iloveyou', 'admin', 'administrator',
  'changeme', 'changeit', 'secret', 'abc123', 'monkey', 'dragon', 'football', 'baseball', 'trustno1', 'jiffy', 'jiffyai', 'agentplatform',
])

/** Returns the reason a password is refused, or null. Length matters more than symbols. */
export function checkPasswordPolicy(password: string, who: { email?: string; name?: string } = {}): string | null {
  if (password.length < 12) return 'the password must be at least 12 characters'
  if (password.length > 200) return 'the password must be at most 200 characters'
  const low = password.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (COMMON.has(low) || COMMON.has(password.toLowerCase())) return 'that password is too common'
  if (new Set(password).size < 5) return 'the password uses too few different characters'
  const local = who.email?.split('@')[0]?.toLowerCase()
  if (local && local.length >= 4 && low.includes(local.replace(/[^a-z0-9]/g, ''))) return 'the password must not contain your email name'
  if (who.email && password.toLowerCase() === who.email.toLowerCase()) return 'the password must not be your email'
  return null
}
