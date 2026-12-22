/** An expected failure of sign-in, invitation or reset, with the HTTP status the API should answer. */
export class AuthError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 429, message: string, readonly code = 'auth') {
    super(message)
  }
}
