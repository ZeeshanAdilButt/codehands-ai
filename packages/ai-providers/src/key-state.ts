import { createHash } from 'node:crypto'

/**
 * What real calls have shown about the login in use. A mark names the key and the settings a call was made with, so what
 * was learned about one key is not said about another.
 */
export class KeyState {
  private no?: string
  private yes?: string
  /** The registry drops its kept readiness answer when this runs. */
  onChange?: () => void

  static mark(...parts: unknown[]): string {
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  }
  refuse(mark: string) {
    this.no = mark
    if (this.yes === mark) this.yes = undefined
    this.onChange?.()
  }
  accept(mark: string) {
    if (this.yes === mark && this.no !== mark) return
    this.yes = mark
    if (this.no === mark) this.no = undefined
    this.onChange?.()
  }
  isRefused(mark: string) {
    return this.no === mark
  }
  isAccepted(mark: string) {
    return this.yes === mark
  }
}

/** What a command line program says when the service turns its key down. */
export const KEY_REFUSED = /\b(401|403)\b|invalid (x-)?api[- ]key|authentication_error/i

/** Asks the service's free list of models whether it takes the key. Only 401 and 403 mean it does not. */
export async function probeKey(f: typeof fetch, url: string, headers: Record<string, string>): Promise<'ok' | 'refused' | 'unknown'> {
  try {
    const res = await f(url, { headers, redirect: 'error', signal: AbortSignal.timeout(5000) })
    await res.body?.cancel()
    return res.status === 401 || res.status === 403 ? 'refused' : res.status >= 500 ? 'unknown' : 'ok'
  } catch {
    return 'unknown'
  }
}
