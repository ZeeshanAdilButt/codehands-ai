/** What the desktop shell offers the page (a folder picker and a way to sign in again). Missing in a plain browser. */
export interface DesktopShell {
  pickFolder?: (o: { title: string; defaultPath?: string }) => Promise<string | null>
  signIn?: () => Promise<boolean>
  /** Turns the voice typing of Windows on or off for the box that has the cursor. */
  voiceTyping?: () => Promise<boolean>
}
export const desktopShell = (): DesktopShell | undefined => (window as unknown as { jiffyDesktop?: DesktopShell }).jiffyDesktop
