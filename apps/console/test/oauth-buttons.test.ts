import { describe, expect, it } from 'vitest'
import { PROVIDER_NAMES, oauthError, providerUrl, withoutOauthError } from '../web/src/oauth-links'

describe('GitHub and Google on the sign-in screens', () => {
  it('starts the sign-in at the server, carrying an invitation safely', () => {
    expect(providerUrl('github')).toBe('/v1/auth/oauth/github/start')
    expect(providerUrl('google', 'jiv_a+b/c&d=e #f')).toBe('/v1/auth/oauth/google/start?invitation=jiv_a%2Bb%2Fc%26d%3De%20%23f')
    expect(PROVIDER_NAMES.github).toBe('GitHub')
  })

  it('reads why the sign-in failed from the address, and takes only that out of it', () => {
    expect(oauthError('?oauth_error=no%20account%20for%20this%20email')).toBe('no account for this email')
    expect(oauthError('')).toBeUndefined()
    expect(oauthError('?token=x')).toBeUndefined()
    expect(withoutOauthError('/login', '?oauth_error=x', '#/runs')).toBe('/#/runs')
    expect(withoutOauthError('/accept-invite', '?token=t&oauth_error=x', '')).toBe('/accept-invite?token=t')
  })
})
