/** The words the build screen uses for what a build used. Plain module, so it is tested without a browser. */

export interface Usage {
  tokensIn?: number
  tokensOut?: number
  costUsd?: number
}

const money = (n: number) => '$' + n.toFixed(n > 0 && n < 0.01 ? 4 : 2)
const num = (n: number) => n.toLocaleString('en-US')

/** For a whole build (with its attempts) or for one attempt (which has only `usage`). */
export function usageText(rec: { provider?: string; usage?: Usage; attempts?: { usage?: Usage }[] }): string {
  const u = rec.usage
  const some = rec.attempts?.some((a) => a.usage?.costUsd !== undefined)
  const cost = u?.costUsd !== undefined
    ? `Cost: ${money(u.costUsd)}.${rec.provider === 'claude-cli' ? " This is Claude Code's own estimate; with a subscription sign-in you are not billed it." : ''}`
    : `Cost: unknown, ${some ? 'not every attempt reported it' : 'there is no figure from the AI provider'}.`
  const tokens = [u?.tokensIn !== undefined ? `${num(u.tokensIn)} in` : '', u?.tokensOut !== undefined ? `${num(u.tokensOut)} out` : ''].filter(Boolean).join(', ')
  return tokens ? `${cost} Tokens: ${tokens}.` : cost
}
