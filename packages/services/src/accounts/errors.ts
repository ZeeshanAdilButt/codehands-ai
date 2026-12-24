/** An expected failure of sign-in, invitation or reset, with the HTTP status the API should answer. */
export class AuthError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 429, message: string, readonly code = 'auth') {
    super(message)
  }
}

/**
 * The first step passed and no session was made: the person must give a code (`verify`) or set two-step sign-in up
 * (`setup`). Not an AuthError, so a caller that does not expect it fails instead of showing it as a refusal.
 */
export class SecondStepNeeded extends Error {
  constructor(readonly challenge: string, readonly mode: 'verify' | 'setup', readonly expiresAt: string) {
    super('a second step is needed to sign in')
  }
}
