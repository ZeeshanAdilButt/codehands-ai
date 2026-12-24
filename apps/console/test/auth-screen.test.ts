import { describe, expect, it } from 'vitest'
import { ApiError } from '../web/src/api'
import { authScreen } from '../web/src/auth-screen'

describe('what a failed sign-in check means', () => {
  it('is the sign-in page only when the server says the sign-in is gone', () => {
    expect(authScreen(new ApiError('sign in', 401, null))).toBe('signin')
  })

  it('is "not answering" for a server error, a refusal of anything else, and a dead network', () => {
    expect(authScreen(new ApiError('boom', 500, null))).toBe('unreachable')
    expect(authScreen(new ApiError('nope', 403, null))).toBe('unreachable')
    expect(authScreen(new TypeError('Failed to fetch'))).toBe('unreachable')
  })
})
