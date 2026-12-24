/** The second step of signing in, without the screens: what is asked, and how the answers read. */
import { ApiError } from './api'

export interface SecondStep {
  /** Absent after a GitHub or Google sign-in: the server then keeps it in a cookie, so it is never in an address. */
  challenge?: string
  mode: 'verify' | 'setup'
}
export interface Secret { secret: string; otpauthUri: string }
export interface SignedIn { redirect?: string }

type Get = <T = any>(path: string) => Promise<T>
type Post = <T = any>(path: string, body?: unknown) => Promise<T>

export const secondStepOf = (answer: any): SecondStep | undefined => answer?.twoFactor
const sent = (s: SecondStep) => (s.challenge ? { challenge: s.challenge } : {})

export const linkStep = async (get: Get): Promise<SecondStep> => ({ mode: (await get<{ mode: SecondStep['mode'] }>('/v1/auth/two-factor/challenge')).mode })
export const verifyStep = (post: Post, s: SecondStep, code: string) => post<SignedIn>('/v1/auth/two-factor/verify', { ...sent(s), code: code.trim() })
export const startEnrol = (post: Post, s: SecondStep) => post<Secret>('/v1/auth/two-factor/enroll/start', sent(s))
export const confirmEnrol = (post: Post, s: SecondStep, code: string) => post<SignedIn & { recoveryCodes: string[] }>('/v1/auth/two-factor/enroll/confirm', { ...sent(s), code: code.trim() })

export const errorCode = (e: unknown): string | undefined => (e instanceof ApiError ? e.body?.code : undefined)
/** True when this half-done sign-in cannot be finished: the person starts again from the sign-in page. */
export const needsNewSignIn = (e: unknown) => ['challenge_expired', 'already_enabled'].includes(errorCode(e) ?? '')

/** Why the person has to start again. The server says the same for a slow sign-in and for too many wrong codes. */
export const restartWords = (code: string | undefined) =>
  code === 'already_enabled'
    ? 'Two-step sign-in is already on for this account. Sign in again.'
    : 'That took too long, or there were too many wrong codes. Sign in again. Check that the time on your phone is set automatically.'

/** Where to go after signing in, when it is somewhere on this site other than the start page. */
export const landing = (redirect: string | null | undefined): string | undefined =>
  redirect && redirect !== '/' && redirect.startsWith('/') && !redirect.startsWith('//') && !redirect.startsWith('/\\') ? redirect : undefined

/** The key a person types into their app when the camera cannot be used. */
export const groupKey = (secret: string) => (secret.replace(/\s/g, '').match(/.{1,4}/g) ?? []).join(' ')

export const codesText = (codes: string[]) => `Code Hands AI recovery codes. Each one works once. Keep them somewhere safe.\n\n${codes.join('\n')}\n`

/** A browser's long name for itself, as "Chrome on Windows". */
export function browserName(userAgent: string | null | undefined): string {
  if (!userAgent) return 'Unknown browser'
  const has = (word: string) => userAgent.includes(word)
  const browser = has('Edg/') ? 'Edge' : has('Firefox/') ? 'Firefox' : has('Chrome/') ? 'Chrome' : has('Safari/') ? 'Safari' : undefined
  const system = has('iPhone') ? 'iPhone' : has('iPad') ? 'iPad' : has('Android') ? 'Android' : has('Windows') ? 'Windows' : has('Mac OS') ? 'Mac' : has('Linux') ? 'Linux' : undefined
  return browser && system ? `${browser} on ${system}` : userAgent.slice(0, 60)
}
