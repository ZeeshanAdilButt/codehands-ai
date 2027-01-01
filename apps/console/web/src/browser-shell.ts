/** Set by the version that runs without a server, in one browser tab (apps/web). Missing everywhere else. */
export interface BrowserShell {
  /** Deletes everything this browser keeps and loads the page again. */
  startOver: () => void
  usage?: { show: () => void }
}
export const browserShell = (): BrowserShell | undefined => (window as unknown as { codehandsBrowser?: BrowserShell }).codehandsBrowser

/** Screens about more than one person, about systems a browser cannot reach, or about a computer or a server. */
const NOT_HERE = new Set(['/projects', '/connections', '/people', '/security', '/database'])
export const notInBrowser = (address: string): boolean => !!browserShell() && NOT_HERE.has('/' + (address.split('?')[0].split('/').filter(Boolean)[0] ?? ''))
