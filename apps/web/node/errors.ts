/** What a visitor reads when a part that needs a computer of its own is asked for. */
export const NEEDS_APP = 'This part needs the desktop app or your own server. It does not work in the browser version.'

/** The kind of error Node gives, with the code the callers look at. */
export const nodeError = (code: string, message: string) => Object.assign(new Error(`${code}: ${message}`), { code })

export const needsApp = (): never => {
  throw Object.assign(new Error(NEEDS_APP), { code: 'ENOENT' })
}
