import { PROVIDER_HOSTS } from '../hosts.ts'

/**
 * Every call out of this version goes through here: to our own files, or to one of the model providers. The page's
 * policy says the same, and this says it again for a host that does not send the policy with the worker's file.
 */
export function closeNetwork(): void {
  const real = globalThis.fetch.bind(globalThis)
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href)
    if (url.origin === location.origin || url.protocol === 'blob:' || url.protocol === 'data:') return real(input, init)
    if (url.protocol !== 'https:' || !PROVIDER_HOSTS.includes(url.host)) throw new TypeError(`The browser version calls only the AI providers, not ${url.host}. For other systems use the desktop app or your own server.`)
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    // Anthropic answers a browser only when the caller says it knows that the key is in the browser
    if (url.host === 'api.anthropic.com') headers.set('anthropic-dangerous-direct-browser-access', 'true')
    // no cookie, no address of this page
    return real(input, { ...init, headers, credentials: 'omit', referrerPolicy: 'no-referrer' })
  }) as typeof fetch
}
