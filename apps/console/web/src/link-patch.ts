/** What Save sends about email links. With links off the hours stay as stored, so they can always be switched off. */
export function linkPatch(links: boolean, hours: number): { answerLinks: boolean; linkHours?: number } | { error: string } {
  if (!links) return { answerLinks: false }
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) return { error: 'Hours a link works must be a whole number from 1 to 168.' }
  return { answerLinks: true, linkHours: hours }
}
