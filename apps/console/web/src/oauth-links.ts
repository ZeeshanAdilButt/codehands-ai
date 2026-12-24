/** "Continue with GitHub / Google": plain page navigations to the server, and the reason it sends back when one fails. */

export const PROVIDER_NAMES: Record<string, string> = { github: 'GitHub', google: 'Google' }

export const providerUrl = (name: string, invitation?: string): string => `/v1/auth/oauth/${name}/start${invitation ? `?invitation=${encodeURIComponent(invitation)}` : ''}`

export const oauthError = (search: string): string | undefined => new URLSearchParams(search).get('oauth_error') ?? undefined

/** The same address without the error, so a reload does not show it again. A sign-in page at /login is the start page. */
export function withoutOauthError(path: string, search: string, hash: string): string {
  const q = new URLSearchParams(search)
  q.delete('oauth_error')
  const rest = q.toString()
  return `${path === '/login' ? '/' : path}${rest ? `?${rest}` : ''}${hash}`
}
