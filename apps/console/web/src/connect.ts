/** Connecting Gmail: the start route needs the workspace header, which a plain page navigation cannot send. */

export const GMAIL_START = `/v1/oauth/google/email/start?format=json&redirect=${encodeURIComponent('/#/connections')}`

export async function startGmailConnect(get: (path: string) => Promise<{ url: string }>, assign: (url: string) => void): Promise<void> {
  assign((await get(GMAIL_START)).url)
}

/** The desktop app finishes the sign-in in the person's browser, so the screen looks for the source that sign-in adds. */
export const gmailArrived = (sources: { name: string; enabled: boolean }[]): boolean => sources.some((s) => s.name === 'email' && s.enabled)
