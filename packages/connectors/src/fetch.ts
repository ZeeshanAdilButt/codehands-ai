import { guardedFetch } from '@ap/ports'

/** The only way connectors reach the network. Tests pass a stub; production passes global fetch, with the address check. */
export type FetchFn = (url: string, init?: any) => Promise<Response>

export const realFetch: FetchFn = guardedFetch((url, init) => (globalThis.fetch as any)(url, init) as Promise<Response>)

export type Sleep = (ms: number) => Promise<void>
export const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export interface Deps {
  fetch?: FetchFn
  sleep?: Sleep
  now?: () => number
}

/** What a connection row gives a driver: non-secret settings and the secret string from the vault. */
export interface DriverContext {
  settings: Record<string, any>
  secret?: string
}

/** The secret in the vault is either a plain string or a JSON object with named parts. */
export function parseSecret(secret: string | undefined): Record<string, string> | string | undefined {
  if (secret === undefined) return undefined
  const t = secret.trim()
  if (t.startsWith('{')) {
    try {
      const o = JSON.parse(t)
      if (o && typeof o === 'object') return o as Record<string, string>
    } catch {
      /* a plain string that starts with a brace */
    }
  }
  return secret
}

export function need(v: unknown, what: string): string {
  if (typeof v !== 'string' || !v) throw new Error(`${what} is missing`)
  return v
}

export function b64url(data: Uint8Array | string): string {
  return Buffer.from(data as any).toString('base64url')
}
