export class HttpError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 500 | 502, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message)
  }
}
